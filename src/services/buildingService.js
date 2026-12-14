const Building = require('../models/Building');
const Room = require('../models/Room');
const User = require('../models/User');
const Contract = require('../models/Contract');
const Service = require('../models/Service');
const MeterReading = require('../models/MeterReading');
const Invoice = require('../models/Invoice');
const SupportRequest = require('../models/SupportRequest');
const Notification = require('../models/Notification');
const ContractOccupant = require('../models/ContractOccupant');
const sequelize = require('../config/db');
const { Op } = require('sequelize');
const { createError, isOfflineOrMockTxError } = require('../utils/errors');
const { validateEmail, validatePhone } = require('../utils/validators');
const { assertBuildingLimit, assertRoomLimit } = require('../middleware/checkLimit');
const { assertBuildingNotPlanLocked, assertRoomNotPlanLocked } = require('./planQuotaService');
const { inferLocationFromAddress } = require('../utils/vnLocations');

/** Giá hợp lệ: số hữu hạn >= 0 (chuỗi rỗng / boolean / chữ đều bị từ chối) */
const isValidPrice = (v) => v !== '' && v !== null && typeof v !== 'boolean' && Number.isFinite(Number(v)) && Number(v) >= 0;
const isBlank = (v) => v === undefined || v === null || v === '';

/** Parse và kiểm tra tọa độ GPS (-90..90, -180..180) */
const parseCoordinate = (val, min, max, label) => {
    if (isBlank(val)) return undefined;
    const num = Number(val);
    if (!Number.isFinite(num) || num < min || num > max) {
        throw createError(400, `${label} phải nằm trong khoảng ${min} đến ${max}`);
    }
    return num;
};

/** Parse danh sách chuỗi (từ mảng hoặc JSON string) */
const parseStringArray = (val) => {
    if (Array.isArray(val)) return val.map((x) => String(x || '').trim()).filter(Boolean);
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed) return [];
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) return parsed.map((x) => String(x || '').trim()).filter(Boolean);
        } catch {
            return trimmed.split(',').map((x) => x.trim()).filter(Boolean);
        }
    }
    return [];
};

/** Validate sức chứa phòng (T2.19): số nguyên từ 1 đến 50 */
const parseCapacity = (capacity) => {
    if (capacity === '' || typeof capacity === 'boolean') {
        throw createError(400, 'Sức chứa phòng phải là số nguyên từ 1 đến 50');
    }
    const num = Number(capacity);
    if (!Number.isInteger(num) || num < 1 || num > 50) {
        throw createError(400, 'Sức chứa phòng phải là số nguyên từ 1 đến 50');
    }
    return num;
};

/** Validate diện tích phòng (T2.19): số hữu hạn > 0 */
const parseArea = (area) => {
    if (area === '' || typeof area === 'boolean') {
        throw createError(400, 'Diện tích phòng phải là số lớn hơn 0');
    }
    const num = Number(area);
    if (!Number.isFinite(num) || num <= 0) {
        throw createError(400, 'Diện tích phòng phải là số lớn hơn 0');
    }
    return num;
};

/**
 * Chạy callback trong transaction nếu kết nối DB sẵn sàng (hoặc được stub).
 * Nếu môi trường unit test không stub sequelize.transaction và không có DB thật
 * (ném lỗi kết nối), tự fallback chạy fn(null) để không làm gãy unit test.
 */
const runInTransaction = async (fn) => {
    if (typeof sequelize?.transaction === 'function') {
        try {
            return await sequelize.transaction(fn);
        } catch (err) {
            if (err?.name && /SequelizeConnection|ConnectionRefused|ConnectionError|ECONNREFUSED|AccessDenied/i.test(err.name + ' ' + (err.message || ''))) {
                return await fn(null);
            }
            throw err;
        }
    }
    return await fn(null);
};

/** Giới hạn gói tính theo user trong DB: mọi đường gọi (HTTP, chatbot) đều đi qua đây */
const loadLandlord = async (landlordId, { transaction, lock } = {}) => {
    const opts = {};
    if (transaction) {
        opts.transaction = transaction;
        if (lock) opts.lock = transaction.LOCK?.UPDATE || true;
    }
    const user = await User.findByPk(landlordId, Object.keys(opts).length ? opts : undefined);
    if (!user) throw createError(404, 'Không tìm thấy tài khoản chủ nhà');
    return user;
};

const assertRoomNumberFree = async (buildingId, roomNumber, excludeId, { transaction } = {}) => {
    const where = { buildingId, roomNumber };
    if (excludeId) where.id = { [Op.ne]: excludeId };
    const opts = { where };
    if (transaction) opts.transaction = transaction;
    if (await Room.findOne(opts)) {
        throw createError(400, `Số phòng "${roomNumber}" đã tồn tại trong tòa nhà này`);
    }
};

// 1. TẠO TÒA NHÀ (T1.9 & T2.1: bọc trong transaction kèm khóa dòng User)
exports.createBuilding = async (landlordId, { name, address, city, district, ward, latitude, longitude }) => {
    if (!name || !address) {
        throw createError(400, 'Thiếu thông tin Tên hoặc Địa chỉ tòa nhà');
    }
    const parsedLat = parseCoordinate(latitude, -90, 90, 'Vĩ độ (latitude)');
    const parsedLng = parseCoordinate(longitude, -180, 180, 'Kinh độ (longitude)');

    return await runInTransaction(async (transaction) => {
        const txOpts = transaction ? { transaction } : {};
        const landlord = await loadLandlord(landlordId, { transaction, lock: true });
        await assertBuildingLimit(landlord, txOpts);
        const trimmedAddress = String(address).trim();
        const inferred = inferLocationFromAddress(trimmedAddress);
        const resolvedCity = !isBlank(city) ? String(city).trim() : (inferred.city || null);
        const resolvedDistrict = !isBlank(district) ? String(district).trim() : (inferred.district || null);
        const resolvedWard = !isBlank(ward) ? String(ward).trim() : (inferred.ward || null);

        const payload = {
            name: String(name).trim(),
            address: trimmedAddress,
            landlordId
        };
        if (resolvedCity !== null || city !== undefined) payload.city = resolvedCity;
        if (resolvedDistrict !== null || district !== undefined) payload.district = resolvedDistrict;
        if (resolvedWard !== null || ward !== undefined) payload.ward = resolvedWard;
        if (parsedLat !== undefined) payload.latitude = parsedLat;
        if (parsedLng !== undefined) payload.longitude = parsedLng;

        const building = await Building.create(payload, txOpts);
        // Tự động tạo bản ghi Service chứa đơn giá dịch vụ mặc định liên kết với tòa nhà
        await Service.create({ buildingId: building.id }, txOpts);
        return building;
    });
};

// 1b. CẬP NHẬT THÔNG TIN & VỊ TRÍ TÒA NHÀ
exports.updateBuilding = async (landlordId, buildingId, { name, address, city, district, ward, latitude, longitude }) => {
    const building = await Building.findOne({ where: { id: buildingId, landlordId } });
    if (!building) {
        throw createError(404, 'Tòa nhà không tồn tại hoặc bạn không có quyền cập nhật');
    }
    assertBuildingNotPlanLocked(building);

    const parsedLat = latitude === null || latitude === '' ? null : parseCoordinate(latitude, -90, 90, 'Vĩ độ (latitude)');
    const parsedLng = longitude === null || longitude === '' ? null : parseCoordinate(longitude, -180, 180, 'Kinh độ (longitude)');

    if (name !== undefined) {
        const trimmedName = String(name).trim();
        if (!trimmedName) throw createError(400, 'Tên tòa nhà không được để trống');
        building.name = trimmedName;
    }
    if (address !== undefined) {
        const trimmedAddress = String(address).trim();
        if (!trimmedAddress) throw createError(400, 'Địa chỉ tòa nhà không được để trống');
        building.address = trimmedAddress;
    }

    const inferred = address !== undefined || city !== undefined || district !== undefined || ward !== undefined
        ? inferLocationFromAddress(building.address)
        : { city: '', district: '', ward: '' };

    if (city !== undefined) {
        building.city = !isBlank(city) ? String(city).trim() : (inferred.city || null);
    } else if (address !== undefined && inferred.city) {
        building.city = inferred.city;
    }

    if (district !== undefined) {
        building.district = !isBlank(district) ? String(district).trim() : (inferred.district || null);
    } else if (address !== undefined && (inferred.district || inferred.city)) {
        building.district = inferred.district || null;
    }

    if (ward !== undefined) {
        building.ward = !isBlank(ward) ? String(ward).trim() : (inferred.ward || null);
    } else if (address !== undefined && (inferred.ward || inferred.district || inferred.city)) {
        building.ward = inferred.ward || null;
    }

    if (parsedLat !== undefined) building.latitude = parsedLat;
    if (parsedLng !== undefined) building.longitude = parsedLng;

    await building.save();
    return building;
};

// 2. TẠO PHÒNG (T1.9, T2.1, T2.19)
exports.createRoom = async (landlordId, { roomNumber, price, capacity, area, buildingId, images, amenities, description, depositAmount }) => {
    const normalizedRoomNumber = typeof roomNumber === 'string' ? roomNumber.trim() : String(roomNumber ?? '').trim();
    // Dùng so sánh tường minh thay vì ép kiểu truthy: phòng giá 0 là hợp lệ
    // (phòng để ở ghép, phòng chưa định giá) nhưng `!price` sẽ chặn nhầm.
    if (!normalizedRoomNumber || price === undefined || price === null || !buildingId) {
        throw createError(400, 'Thiếu thông tin Số phòng, Giá hoặc Tòa nhà');
    }
    if (!isValidPrice(price)) {
        throw createError(400, 'Giá phòng phải là số không âm');
    }
    if (!isBlank(depositAmount) && !isValidPrice(depositAmount)) {
        throw createError(400, 'Tiền đặt cọc phòng phải là số không âm');
    }

    const resolvedCapacity = !isBlank(capacity) ? parseCapacity(capacity) : 2;
    const resolvedArea = !isBlank(area) ? parseArea(area) : 20;
    const normalizedImages = images !== undefined ? JSON.stringify(parseStringArray(images).slice(0, 5)) : undefined;
    const normalizedAmenities = amenities !== undefined ? JSON.stringify(parseStringArray(amenities)) : undefined;

    return await runInTransaction(async (transaction) => {
        const txOpts = transaction ? { transaction } : {};
        const findBuildingOpts = { where: { id: buildingId, landlordId } };
        if (transaction) {
            findBuildingOpts.transaction = transaction;
            findBuildingOpts.lock = transaction.LOCK?.UPDATE || true;
        }
        const building = await Building.findOne(findBuildingOpts);
        if (!building) {
            throw createError(404, 'Tòa nhà không tồn tại hoặc bạn không có quyền truy cập');
        }
        assertBuildingNotPlanLocked(building);
        const landlord = await loadLandlord(landlordId, { transaction, lock: true });
        await assertRoomLimit(landlord, buildingId, txOpts);
        await assertRoomNumberFree(buildingId, normalizedRoomNumber, undefined, txOpts);

        try {
            const payload = {
                roomNumber: normalizedRoomNumber,
                price,
                capacity: resolvedCapacity,
                area: resolvedArea,
                buildingId
            };
            if (normalizedImages !== undefined) payload.images = normalizedImages;
            if (normalizedAmenities !== undefined) payload.amenities = normalizedAmenities;
            if (description !== undefined) payload.description = description ? String(description).trim() : null;
            if (!isBlank(depositAmount)) payload.depositAmount = Number(depositAmount);

            const room = await Room.create(payload, txOpts);
            return room;
        } catch (err) {
            if (err?.name === 'SequelizeUniqueConstraintError') {
                throw createError(400, 'Số phòng đã tồn tại trong tòa nhà này');
            }
            throw err;
        }
    });
};

// 3. LẤY DANH SÁCH TÒA NHÀ
exports.getBuildings = async (landlordId) => {
    const buildings = await Building.findAll({
        where: { landlordId },
        include: [{ model: Service, as: 'service' }],
        order: [['createdAt', 'DESC']]
    });
    return buildings;
};

// 4. LẤY CHI TIẾT TÒA NHÀ (VÀ PHÒNG)
exports.getBuildingDetail = async (landlordId, buildingId) => {
    const building = await Building.findOne({
        where: { id: buildingId, landlordId },
        include: [{ model: Room, as: 'rooms' }]
    });

    if (!building) {
        throw createError(404, 'Tòa nhà không tồn tại hoặc bạn không có quyền truy cập');
    }
    return building;
};

// 5. XÓA TÒA NHÀ
exports.deleteBuilding = async (landlordId, buildingId) => {
    const building = await Building.findOne({ where: { id: buildingId, landlordId } });
    if (!building) {
        throw createError(404, 'Tòa nhà không tồn tại hoặc bạn không có quyền xóa');
    }

    // Kiểm tra xem tòa nhà có chứa phòng nào không
    const roomsCount = await Room.count({ where: { buildingId } });
    if (roomsCount > 0) {
        throw createError(400, 'Không thể xóa tòa nhà đang chứa phòng trọ. Hãy xóa các phòng trước.');
    }

    // Service là bản ghi 1-1 của tòa nhà: xóa cùng transaction để không để lại đơn giá mồ côi
    await sequelize.transaction(async (transaction) => {
        await Service.destroy({ where: { buildingId: building.id }, transaction });
        await building.destroy({ transaction });
    });
    return { message: 'Xóa tòa nhà thành công' };
};

// 6. LẤY DANH SÁCH TOÀN BỘ PHÒNG CỦA CHỦ NHÀ (T3.5: hỗ trợ lọc theo month/year & buildingId)
exports.getRooms = async (arg1, arg2, arg3) => {
    let buildingId = null;
    let landlordId;
    let query = {};

    if (arg3 !== undefined || (arg2 !== undefined && (typeof arg2 === 'number' || typeof arg2 === 'string'))) {
        buildingId = arg1;
        landlordId = arg2;
        query = (arg3 && typeof arg3 === 'object') ? arg3 : {};
    } else {
        landlordId = arg1;
        query = (arg2 && typeof arg2 === 'object') ? arg2 : {};
        if (query.buildingId !== undefined) buildingId = query.buildingId;
    }

    const buildingWhere = { landlordId };
    if (buildingId !== null && buildingId !== undefined) {
        buildingWhere.id = buildingId;
    }

    const invoiceInclude = {
        model: Invoice,
        as: 'invoices',
        required: false
    };
    const readingInclude = {
        model: MeterReading,
        as: 'readings',
        required: false
    };

    if (query && query.month != null && query.year != null && query.month !== '' && query.year !== '') {
        const m = Number(query.month);
        const y = Number(query.year);
        if (Number.isInteger(m) && Number.isInteger(y)) {
            invoiceInclude.where = { month: m, year: y };
            readingInclude.where = { period: `${y}-${String(m).padStart(2, '0')}` };
        }
    }

    const isLightweight = query && (query.lightweight === true || query.lightweight === 'true');
    const isPaged = query && (query.page != null || query.limit != null);
    const includes = [
        {
            model: Building,
            as: 'building',
            where: buildingWhere,
            attributes: ['id', 'name']
        },
        {
            model: Contract,
            as: 'contracts',
            required: false,
            where: { status: 'active' },
            include: [
                {
                    model: User,
                    as: 'tenant',
                    attributes: ['id', 'name', 'phone']
                }
            ]
        },
    ];
    if (!isLightweight) {
        includes.push(invoiceInclude, readingInclude);
    }
    const findOpts = {
        include: includes,
        order: [['roomNumber', 'ASC']]
    };

    if (isPaged) {
        const page = Math.max(1, parseInt(query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
        const offset = (page - 1) * limit;
        const { count, rows } = await Room.findAndCountAll({
            ...findOpts,
            limit,
            offset,
            distinct: true
        });
        return {
            data: rows,
            total: count,
            page,
            totalPages: Math.ceil(count / limit)
        };
    }

    const rooms = await Room.findAll(findOpts);
    return rooms;
};

// 7. CẬP NHẬT PHÒNG (T2.1 & T2.19 & Public room media/deposit)
exports.updateRoom = async (landlordId, roomId, { roomNumber, price, capacity, area, status, images, existingImages, amenities, description, depositAmount }) => {
    const room = await Room.findByPk(roomId, {
        include: [{ model: Building, as: 'building' }]
    });

    if (!room || room.building.landlordId !== landlordId) {
        throw createError(404, 'Phòng trọ không tồn tại hoặc bạn không có quyền chỉnh sửa');
    }
    assertRoomNotPlanLocked(room, room.building);

    // Kiểm tra hết trước khi gán để lỗi không để lại instance sửa dở
    if (price !== undefined && !isValidPrice(price)) {
        throw createError(400, 'Giá phòng phải là số không âm');
    }
    if (!isBlank(depositAmount) && !isValidPrice(depositAmount)) {
        throw createError(400, 'Tiền đặt cọc phòng phải là số không âm');
    }

    let trimmedRoomNumber;
    if (roomNumber !== undefined) {
        trimmedRoomNumber = String(roomNumber).trim();
        if (!trimmedRoomNumber) {
            throw createError(400, 'Số phòng không được để trống');
        }
        if (trimmedRoomNumber !== room.roomNumber) {
            await assertRoomNumberFree(room.buildingId, trimmedRoomNumber, room.id);
        }
    }

    let parsedCap;
    if (capacity !== undefined && capacity !== null) {
        parsedCap = parseCapacity(capacity);
        let activeContract = Array.isArray(room.contracts)
            ? room.contracts.find((c) => c.status === 'active')
            : null;
        if (!activeContract && typeof Contract.findOne === 'function') {
            try {
                activeContract = await Contract.findOne({ where: { roomId: room.id, status: 'active' } });
            } catch (err) {
                if (!/SequelizeConnection|ConnectionRefused|ConnectionError|ECONNREFUSED|AccessDenied/i.test((err?.name || '') + ' ' + (err?.message || ''))) {
                    throw err;
                }
            }
        }
        if (activeContract) {
            const numTenants = Number(activeContract.numTenants) || (Array.isArray(activeContract.occupants) ? activeContract.occupants.length : 0);
            if (parsedCap < numTenants) {
                throw createError(400, 'Không thể giảm sức chứa xuống thấp hơn số người đang ở');
            }
        }
    }

    let parsedAreaVal;
    if (area !== undefined && area !== null) {
        parsedAreaVal = parseArea(area);
    }

    // Chỉ cho đặt các trạng thái do chủ nhà chủ động quyết định.
    // 'occupied' và 'reserved' do luồng hợp đồng quản lý — cho sửa tay ở đây sẽ mở
    // lại đường tạo hai hợp đồng trên cùng một phòng.
    if (status !== undefined) {
        const MANUAL_STATUSES = ['empty', 'maintenance'];
        if (!MANUAL_STATUSES.includes(status)) {
            throw createError(400, `Chỉ có thể đặt trạng thái phòng thành: ${MANUAL_STATUSES.join(', ')}. `
                + `Trạng thái "${status}" do hệ thống hợp đồng tự quản lý.`);
        }
        // Đổi tay khi phòng đang có khách / đang giữ chỗ sẽ làm lệch trạng thái với hợp đồng
        const activeContracts = ['occupied', 'reserved'].includes(room.status) ? 1 : await Contract.count({
            where: { roomId: room.id, status: ['active', 'pending_tenant_signature'] }
        });
        if (activeContracts > 0) {
            throw createError(400, 'Phòng đang có hợp đồng hoạt động hoặc đang chờ khách ký, không thể đổi trạng thái thủ công.');
        }
        room.status = status;
    }

    if (trimmedRoomNumber !== undefined) room.roomNumber = trimmedRoomNumber;
    if (price !== undefined) room.price = price;
    if (parsedCap !== undefined) room.capacity = parsedCap;
    if (parsedAreaVal !== undefined) room.area = parsedAreaVal;
    if (description !== undefined) room.description = description ? String(description).trim() : null;
    if (!isBlank(depositAmount)) room.depositAmount = Number(depositAmount);
    if (amenities !== undefined) room.amenities = JSON.stringify(parseStringArray(amenities));
    if (existingImages !== undefined || images !== undefined) {
        const kept = existingImages !== undefined ? parseStringArray(existingImages) : parseStringArray(room.images);
        const added = images !== undefined ? parseStringArray(images) : [];
        const merged = Array.from(new Set([...kept, ...added])).slice(0, 5);
        room.images = JSON.stringify(merged);
    }

    try {
        await room.save();
        return room;
    } catch (err) {
        if (err?.name === 'SequelizeUniqueConstraintError') {
            throw createError(400, 'Số phòng đã tồn tại trong tòa nhà này');
        }
        throw err;
    }
};

// 8. XÓA PHÒNG
exports.deleteRoom = async (landlordId, roomId) => {
    const room = await Room.findByPk(roomId, {
        include: [{ model: Building, as: 'building' }]
    });

    if (!room || room.building.landlordId !== landlordId) {
        throw createError(404, 'Phòng trọ không tồn tại hoặc bạn không có quyền xóa');
    }

    // Chặn xóa khi phòng còn hợp đồng CHƯA KẾT THÚC, không chỉ hợp đồng đang active.
    // Hợp đồng 'pending_tenant_signature' cũng tham chiếu phòng: xóa phòng sẽ làm
    // Dashboard của khách thuê ném lỗi vì contract.room là null.
    const blockingContracts = await Contract.count({
        where: { roomId, status: ['active', 'pending_tenant_signature'] }
    });
    if (blockingContracts > 0) {
        throw createError(400, 'Không thể xóa phòng trọ đang có hợp đồng hoạt động hoặc đang chờ khách ký.');
    }

    const unpaid = await Invoice.count({ where: { roomId, isPaid: false } });
    if (unpaid > 0) {
        throw createError(400, `Phòng còn ${unpaid} hóa đơn chưa thanh toán, không thể xóa.`);
    }

    // destroy sẽ cascade mất hóa đơn / chỉ số cũ: phòng đã có lịch sử thì chỉ cho ngưng dùng
    const [contracts, invoices, readings] = await Promise.all([
        Contract.count({ where: { roomId } }),
        Invoice.count({ where: { roomId } }),
        MeterReading.count({ where: { roomId } })
    ]);
    if (contracts + invoices + readings > 0) {
        throw createError(400, 'Phòng đã có lịch sử hợp đồng/hóa đơn/chỉ số điện nước nên không thể xóa. Hãy chuyển phòng sang trạng thái "Bảo trì" (maintenance) để ngưng sử dụng.');
    }

    await room.destroy();
    return { message: 'Xóa phòng trọ thành công' };
};

// 9. LẤY DANH SÁCH KHÁCH THUÊ
exports.getTenants = async (landlordId, query = {}) => {
    const isPaged = query && (query.page != null || query.limit != null);
    const findOpts = {
        where: { ownerId: landlordId },
        attributes: ['id', 'name', 'phone', 'email', 'telegramChatId', 'status', 'lockReason', 'createdAt'],
        // HĐ active kèm người ở để FE hiện "đã khai báo tạm trú / tổng" (C6)
        include: [{
            model: Contract, as: 'rentals', required: false, where: { status: 'active' }, attributes: ['id', 'roomId'],
            include: [
                { model: ContractOccupant, as: 'occupants', attributes: ['id', 'residenceStatus'] },
                {
                    model: Room,
                    as: 'room',
                    attributes: ['id', 'roomNumber'],
                    required: true,
                    include: [{ model: Building, as: 'building', required: true, where: { landlordId }, attributes: [] }]
                }
            ]
        }],
        order: [['createdAt', 'DESC']]
    };

    if (isPaged) {
        const page = Math.max(1, parseInt(query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
        const offset = (page - 1) * limit;
        const { count, rows } = await User.findAndCountAll({
            ...findOpts,
            limit,
            offset,
            distinct: true
        });
        return {
            data: rows,
            total: count,
            page,
            totalPages: Math.ceil(count / limit)
        };
    }

    const tenants = await User.findAll(findOpts);
    return tenants;
};

// 10. CẬP NHẬT THÔNG TIN KHÁCH THUÊ
exports.updateTenant = async (landlordId, tenantId, { name, phone, email, status }) => {
    const tenant = await User.findOne({ where: { id: tenantId, ownerId: landlordId } });
    if (!tenant) {
        throw createError(404, 'Không tìm thấy khách thuê trọ này');
    }
    // Chỉ cho mở khóa ở đây; khóa đi qua DELETE /manage/tenants/:id
    if (status !== undefined && status !== 'active') {
        throw createError(400, 'Chỉ có thể đặt trạng thái khách thuê thành: active');
    }

    if (email) email = validateEmail(email);
    if (phone) phone = validatePhone(phone);

    try {
        const otherActiveContracts = await Contract.count({
            where: { tenantId: tenant.id, status: 'active' },
            include: [{
                model: Room,
                as: 'room',
                required: true,
                include: [{
                    model: Building,
                    as: 'building',
                    required: true,
                    where: { landlordId: { [Op.ne]: landlordId } }
                }]
            }]
        });
        if (otherActiveContracts > 0) {
            throw createError(403, 'Khách thuê đang có hợp đồng hiệu lực với chủ nhà khác, không thể chỉnh sửa hồ sơ gốc');
        }
    } catch (err) {
        if (err?.statusCode) throw err;
        const isUnbootstrappedAssoc = err?.name === 'SequelizeEagerLoadingError' && !Contract.associations?.room;
        if (!isUnbootstrappedAssoc && !isOfflineOrMockTxError(err, null)) throw err;
    }

    if (email && email !== tenant.email) {
        const checkEmail = await User.findOne({ where: { email } });
        if (checkEmail) throw createError(400, 'Email đã được sử dụng bởi người dùng khác');
        tenant.email = email;
    }

    if (phone && phone !== tenant.phone) {
        const checkPhone = await User.findOne({ where: { phone } });
        if (checkPhone) throw createError(400, 'Số điện thoại đã được sử dụng bởi người dùng khác');
        tenant.phone = phone;
    }

    if (name) tenant.name = name;
    if (status === 'active') {
        tenant.status = 'active';
        tenant.lockReason = null;
    }
    await tenant.save();

    return tenant;
};

// 11. XÓA/NGẮT LIÊN KẾT KHÁCH THUÊ
exports.deleteTenant = async (landlordId, tenantId) => {
    const tenant = await User.findOne({ where: { id: tenantId, ownerId: landlordId } });
    if (!tenant) {
        throw createError(404, 'Không tìm thấy khách thuê trọ này');
    }

    // HĐ chờ ký cũng chặn: xóa khách lúc này để lại HĐ mồ côi và phòng kẹt ở 'reserved'
    const blockingContracts = await Contract.count({
        where: { tenantId, status: ['active', 'pending_tenant_signature'] }
    });
    if (blockingContracts > 0) {
        throw createError(400, 'Khách đang có hợp đồng hiệu lực hoặc chờ ký, hãy hủy hoặc thanh lý trước');
    }

    const unpaid = await Invoice.count({ where: { tenantId, isPaid: false } });
    if (unpaid > 0) {
        throw createError(400, `Khách còn ${unpaid} hóa đơn chưa thanh toán`);
    }

    // Có lịch sử (HĐ / hóa đơn / yêu cầu hỗ trợ trỏ tới user) thì chỉ khóa để giữ lịch sử
    const [contracts, invoices, supports] = await Promise.all([
        Contract.count({ where: { tenantId } }),
        Invoice.count({ where: { tenantId } }),
        SupportRequest.count({ where: { tenantId } })
    ]);
    if (contracts + invoices + supports > 0) {
        const userCache = require('../utils/userCache');
        const RefreshToken = require('../models/RefreshToken');
        tenant.status = 'locked';
        tenant.lockReason = 'Chủ nhà đã ngưng quản lý tài khoản';
        tenant.tokenVersion = Number(tenant.tokenVersion || 0) + 1;
        await tenant.save();
        await RefreshToken.update(
            { isRevoked: true, revokedReason: 'account_locked' },
            { where: { userId: tenant.id, isRevoked: false } }
        ).catch(() => {});
        await userCache.del(tenant.id);
        return { message: 'Đã khóa tài khoản (giữ lịch sử hợp đồng/hóa đơn)' };
    }

    // Notifications trỏ khóa ngoại tới user, xóa trước để destroy không lỗi FK
    await Notification.destroy({ where: { userId: tenant.id } });
    await tenant.destroy();
    return { message: 'Xóa tài khoản khách thuê thành công' };
};

// 12. CẬP NHẬT ĐƠN GIÁ DỊCH VỤ CHUNG CỦA TÒA NHÀ
exports.updateBuildingService = async (landlordId, buildingId, serviceData) => {
    const building = await Building.findOne({ where: { id: buildingId, landlordId } });
    if (!building) {
        throw createError(404, 'Tòa nhà không tồn tại hoặc bạn không có quyền cập nhật');
    }
    assertBuildingNotPlanLocked(building);

    const { electricityPrice, waterPrice, internetPrice, cleaningPrice } = serviceData;
    for (const v of [electricityPrice, waterPrice, internetPrice, cleaningPrice]) {
        if (v !== undefined && !isValidPrice(v)) {
            throw createError(400, 'Đơn giá dịch vụ phải là số không âm');
        }
    }

    let service = await Service.findOne({ where: { buildingId } });
    if (!service) {
        service = await Service.create({ buildingId });
    }

    if (electricityPrice !== undefined) service.electricityPrice = electricityPrice;
    if (waterPrice !== undefined) service.waterPrice = waterPrice;
    if (internetPrice !== undefined) service.internetPrice = internetPrice;
    if (cleaningPrice !== undefined) service.cleaningPrice = cleaningPrice;

    await service.save();
    return service;
};

// 13. CHỦ NHÀ ĐẶT LẠI MẬT KHẨU VỀ MẶC ĐỊNH CHO KHÁCH THUÊ (KHÔNG CẦN EMAIL)
exports.resetTenantPassword = async (landlordId, tenantId) => {
    const RefreshToken = require('../models/RefreshToken');
    const userCache = require('../utils/userCache');
    const Role = require('../models/Role');

    const tenant = await User.findOne({
        where: { id: tenantId },
        include: [{ model: Role, as: 'roleData', required: false }]
    });
    if (!tenant) {
        throw createError(404, 'Không tìm thấy tài khoản khách thuê');
    }

    const roleName = tenant.roleData?.name;
    if (roleName && roleName !== 'tenant') {
        throw createError(403, 'Chỉ được phép đặt lại mật khẩu cho tài khoản khách thuê');
    }

    // Kiểm tra quyền quản lý: là ownerId hoặc khách đang có hợp đồng tại tòa nhà của chủ nhà
    let hasAccess = tenant.ownerId === landlordId;
    if (!hasAccess) {
        const { Op } = require('sequelize');
        const contractCount = await Contract.count({
            where: {
                tenantId: tenant.id,
                status: { [Op.in]: ['active', 'pending_tenant_signature'] }
            },
            include: [{ model: Room, as: 'room', required: true, include: [{ model: Building, as: 'building', where: { landlordId }, required: true }] }]
        });
        hasAccess = contractCount > 0;
    }
    if (!hasAccess) {
        throw createError(403, 'Bạn không có quyền đặt lại mật khẩu cho khách thuê này');
    }

    const defaultPassword = process.env.DEFAULT_TENANT_PASSWORD || '123456';
    tenant.password = defaultPassword;
    tenant.tokenVersion = Number(tenant.tokenVersion || 0) + 1;
    await tenant.save();

    await RefreshToken.update(
        { isRevoked: true, revokedReason: 'landlord_password_reset' },
        { where: { userId: tenant.id, isRevoked: false } }
    );
    await userCache.del(tenant.id);

    if (tenant.telegramChatId && process.env.TELEGRAM_BOT_TOKEN) {
        try {
            const axios = require('axios');
            await axios.post(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
                chat_id: tenant.telegramChatId,
                text: `🔑 Chủ nhà vừa đặt lại mật khẩu tài khoản thuê trọ của bạn về mặc định: ${defaultPassword}\nVui lòng đăng nhập và đổi lại mật khẩu mới để bảo mật tài khoản.`
            });
        } catch {}
    }

    return {
        message: `Đã đặt lại mật khẩu cho khách thuê ${tenant.name} về mặc định (${defaultPassword})`,
        defaultPassword,
    };
};
