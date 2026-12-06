const { Op } = require('sequelize');
const sequelize = require('../config/db');
const User = require('../models/User');
const Plan = require('../models/Plan');
const Building = require('../models/Building');
const Room = require('../models/Room');
const Contract = require('../models/Contract');
const userCache = require('../utils/userCache');
const { createError } = require('../utils/errors');

const withTransaction = async (fn, existingTx = null) => {
    if (existingTx) return fn(existingTx);
    if (sequelize && typeof sequelize.transaction === 'function') {
        try {
            return await sequelize.transaction(fn);
        } catch (err) {
            if (
                err?.name === 'SequelizeConnectionRefusedError' ||
                err?.name === 'SequelizeConnectionError' ||
                err?.name === 'SequelizeHostNotReachableError'
            ) {
                return fn(null);
            }
            throw err;
        }
    }
    return fn(null);
};

const toPlain = (row) => (row && typeof row.toJSON === 'function' ? row.toJSON() : row);

const isUnlimited = (limit) => limit === -1 || limit === null || limit === undefined || Number(limit) >= 9999;

const assertBuildingNotPlanLocked = (building) => {
    if (building && building.isPlanLocked) {
        const err = createError(403, 'Tòa nhà này đang tạm khóa do vượt quá giới hạn gói hiện tại. Vui lòng nâng cấp gói để tiếp tục thao tác.');
        err.code = 'PLAN_QUOTA_LOCKED';
        throw err;
    }
};

const assertRoomNotPlanLocked = (room, building = null) => {
    if (building) assertBuildingNotPlanLocked(building);
    if (room && room.isPlanLocked) {
        const err = createError(403, 'Phòng này đang tạm khóa do vượt quá giới hạn gói hiện tại. Vui lòng nâng cấp gói để tiếp tục thao tác.');
        err.code = 'PLAN_QUOTA_LOCKED';
        throw err;
    }
};

const assertRoomAndBuildingNotPlanLocked = async (roomId, { transaction } = {}) => {
    if (!roomId || typeof Room.findByPk !== 'function') return;
    const opts = transaction ? { transaction } : {};
    const room = await Room.findByPk(roomId, opts);
    if (!room) return;
    let building = null;
    if (room.buildingId && typeof Building.findByPk === 'function') {
        building = await Building.findByPk(room.buildingId, opts);
    }
    assertRoomNotPlanLocked(room, building);
};

/**
 * Tự động đồng bộ trạng thái khóa (isPlanLocked) của tòa nhà và phòng khi gói của chủ nhà thay đổi hoặc hết hạn.
 * Ưu tiên giữ lại các tòa/phòng đang có hợp đồng active nhiều nhất, sau đó theo thời gian tạo sớm nhất.
 */
const reconcileQuotaLocksForUser = async (userId, planName, { transaction = null, skipUserUpdate = false, planOverride = null } = {}) => {
    return withTransaction(async (t) => {
        const txOpt = t ? { transaction: t } : {};
        const normalizedPlan = String(planName || 'free').toLowerCase();
        const plan = (planOverride ? toPlain(planOverride) : null)
            || toPlain(await Plan.findOne({ where: { name: normalizedPlan }, ...txOpt }))
            || {
                name: 'free',
                maxBuildings: 1,
                maxRoomsPerBuilding: 5,
            };

        const buildings = ((await Building.findAll({ where: { landlordId: userId }, ...txOpt })) || []).map(toPlain);
        if (buildings.length === 0) {
            if (!skipUserUpdate) {
                await User.update({ quotaSelectionLocked: false }, { where: { id: userId }, ...txOpt });
            }
            await userCache.del(userId);
            return { unlimited: isUnlimited(plan.maxBuildings), unlockedBuildings: [], lockedBuildings: [], unlockedRooms: [], lockedRooms: [] };
        }

        const buildingIds = buildings.map((b) => b.id);

        if (isUnlimited(plan.maxBuildings) && isUnlimited(plan.maxRoomsPerBuilding)) {
            await Building.update({ isPlanLocked: false }, { where: { landlordId: userId }, ...txOpt });
            await Room.update({ isPlanLocked: false }, { where: { buildingId: { [Op.in]: buildingIds } }, ...txOpt });
            if (!skipUserUpdate) {
                await User.update({ quotaSelectionLocked: false }, { where: { id: userId }, ...txOpt });
            }
            await userCache.del(userId);
            return { unlimited: true, unlockedBuildings: buildingIds, lockedBuildings: [], unlockedRooms: [], lockedRooms: [] };
        }

        const rooms = ((await Room.findAll({ where: { buildingId: { [Op.in]: buildingIds } }, ...txOpt })) || []).map(toPlain);
        const roomIds = rooms.map((r) => r.id);

        let activeRoomSet = new Set();
        if (roomIds.length > 0 && typeof Contract.findAll === 'function') {
            const activeContracts = (await Contract.findAll({
                where: { roomId: { [Op.in]: roomIds }, status: 'active' },
                attributes: ['roomId'],
                ...txOpt,
            })) || [];
            activeRoomSet = new Set(activeContracts.map((c) => c.roomId));
        }

        // Đếm số hợp đồng active theo từng tòa để ưu tiên giữ lại
        const activeCountByBuilding = new Map();
        for (const r of rooms) {
            if (activeRoomSet.has(r.id)) {
                activeCountByBuilding.set(r.buildingId, (activeCountByBuilding.get(r.buildingId) || 0) + 1);
            }
        }

        const maxB = isUnlimited(plan.maxBuildings) ? buildings.length : Math.max(0, Number(plan.maxBuildings));
        const sortedBuildings = [...buildings].sort((a, b) => {
            const diffActive = (activeCountByBuilding.get(b.id) || 0) - (activeCountByBuilding.get(a.id) || 0);
            if (diffActive !== 0) return diffActive;
            const timeA = a.createdAt ? new Date(a.createdAt).getTime() : a.id;
            const timeB = b.createdAt ? new Date(b.createdAt).getTime() : b.id;
            return timeA - timeB;
        });

        const unlockedBuildings = sortedBuildings.slice(0, maxB).map((b) => b.id);
        const lockedBuildings = sortedBuildings.slice(maxB).map((b) => b.id);
        const unlockedBuildingSet = new Set(unlockedBuildings);

        const unlockedRooms = [];
        const lockedRooms = [];

        for (const b of buildings) {
            const bRooms = rooms.filter((r) => r.buildingId === b.id);
            if (!unlockedBuildingSet.has(b.id)) {
                for (const r of bRooms) lockedRooms.push(r.id);
                continue;
            }
            const maxR = isUnlimited(plan.maxRoomsPerBuilding) ? bRooms.length : Math.max(0, Number(plan.maxRoomsPerBuilding));
            const sortedRooms = [...bRooms].sort((a, bRoom) => {
                const aActive = activeRoomSet.has(a.id) ? 1 : 0;
                const bActive = activeRoomSet.has(bRoom.id) ? 1 : 0;
                if (bActive !== aActive) return bActive - aActive;
                const timeA = a.createdAt ? new Date(a.createdAt).getTime() : a.id;
                const timeB = bRoom.createdAt ? new Date(bRoom.createdAt).getTime() : bRoom.id;
                return timeA - timeB;
            });
            for (const r of sortedRooms.slice(0, maxR)) unlockedRooms.push(r.id);
            for (const r of sortedRooms.slice(maxR)) lockedRooms.push(r.id);
        }

        if (unlockedBuildings.length > 0) {
            await Building.update({ isPlanLocked: false }, { where: { id: { [Op.in]: unlockedBuildings } }, ...txOpt });
        }
        if (lockedBuildings.length > 0) {
            await Building.update({ isPlanLocked: true }, { where: { id: { [Op.in]: lockedBuildings } }, ...txOpt });
        }
        if (unlockedRooms.length > 0) {
            await Room.update({ isPlanLocked: false }, { where: { id: { [Op.in]: unlockedRooms } }, ...txOpt });
        }
        if (lockedRooms.length > 0) {
            await Room.update({ isPlanLocked: true }, { where: { id: { [Op.in]: lockedRooms } }, ...txOpt });
        }

        if (!skipUserUpdate) {
            await User.update({ quotaSelectionLocked: false }, { where: { id: userId }, ...txOpt });
        }
        await userCache.del(userId);

        return { unlimited: false, unlockedBuildings, lockedBuildings, unlockedRooms, lockedRooms };
    }, transaction);
};

/**
 * Cho phép chủ nhà tự chọn tòa nhà & phòng giữ lại (Mức 2):
 * - Lần đầu (quotaSelectionLocked = false): được chọn tự do trong giới hạn gói, sau đó chốt quotaSelectionLocked = true.
 * - Các lần sau (quotaSelectionLocked = true): CHỈ được mở khóa thêm nếu có slot trống do vừa xóa bớt tài nguyên active;
 *   cấm khóa ngược lại các tòa/phòng đang active (chống hoán đổi qua lại).
 */
const applyUserQuotaSelection = async (userId, { activeBuildingIds = [], activeRoomIds = [] } = {}) => {
    return withTransaction(async (t) => {
        const txOpt = t ? { transaction: t } : {};
        const user = toPlain(await User.findByPk(userId, txOpt));
        if (!user) throw createError(404, 'Không tìm thấy tài khoản chủ nhà');

        const planName = String(user.plan || 'free').toLowerCase();
        const plan = toPlain(await Plan.findOne({ where: { name: planName }, ...txOpt })) || {
            name: 'free',
            maxBuildings: 1,
            maxRoomsPerBuilding: 5,
        };

        const buildings = ((await Building.findAll({ where: { landlordId: userId }, ...txOpt })) || []).map(toPlain);
        const buildingIds = buildings.map((b) => b.id);
        const buildingSet = new Set(buildingIds);

        const rooms = buildingIds.length > 0
            ? ((await Room.findAll({ where: { buildingId: { [Op.in]: buildingIds } }, ...txOpt })) || []).map(toPlain)
            : [];
        const roomMap = new Map(rooms.map((r) => [r.id, r]));

        const reqBuildingIds = [...new Set((activeBuildingIds || []).map(Number))].filter((id) => buildingSet.has(id));
        const reqRoomIds = [...new Set((activeRoomIds || []).map(Number))].filter((id) => roomMap.has(id));

        const maxB = isUnlimited(plan.maxBuildings) ? buildings.length : Math.max(0, Number(plan.maxBuildings));
        const maxR = isUnlimited(plan.maxRoomsPerBuilding) ? rooms.length : Math.max(0, Number(plan.maxRoomsPerBuilding));

        if (reqBuildingIds.length > maxB) {
            throw createError(400, `Gói ${planName.toUpperCase()} chỉ cho phép giữ tối đa ${maxB} tòa nhà.`);
        }

        const reqBuildingSet = new Set(reqBuildingIds);
        const roomCountByBuilding = new Map();
        for (const rId of reqRoomIds) {
            const room = roomMap.get(rId);
            if (!reqBuildingSet.has(room.buildingId)) {
                throw createError(400, 'Không thể chọn giữ lại phòng thuộc tòa nhà đang bị khóa.');
            }
            const nextCount = (roomCountByBuilding.get(room.buildingId) || 0) + 1;
            if (nextCount > maxR) {
                throw createError(400, `Gói ${planName.toUpperCase()} chỉ cho phép giữ tối đa ${maxR} phòng mỗi tòa nhà.`);
            }
            roomCountByBuilding.set(room.buildingId, nextCount);
        }

        // Chống hoán đổi qua lại sau khi đã chốt 1 lần
        if (user.quotaSelectionLocked) {
            const currentActiveBuildings = buildings.filter((b) => !b.isPlanLocked);
            const currentActiveRooms = rooms.filter((r) => !r.isPlanLocked);

            const hasBuildingSlot = currentActiveBuildings.length < maxB && buildings.some((b) => b.isPlanLocked);
            const hasRoomSlot = currentActiveBuildings.some((b) => {
                const bRooms = rooms.filter((r) => r.buildingId === b.id);
                const activeInB = bRooms.filter((r) => !r.isPlanLocked).length;
                const lockedInB = bRooms.filter((r) => r.isPlanLocked).length;
                return activeInB < maxR && lockedInB > 0;
            });

            if (!hasBuildingSlot && !hasRoomSlot) {
                const err = createError(403, 'Bạn đã xác nhận danh sách giữ lại cho đợt hạ gói này và không thể hoán đổi qua lại. Hãy xóa bớt tài nguyên đang hoạt động hoặc nâng cấp gói.');
                err.code = 'QUOTA_SELECTION_LOCKED';
                throw err;
            }

            // Đảm bảo mọi tòa nhà và phòng đang active KHÔNG bị bỏ chọn (không cho swap)
            for (const b of currentActiveBuildings) {
                if (!reqBuildingSet.has(b.id)) {
                    const err = createError(403, 'Không thể khóa lại tòa nhà đang hoạt động để hoán đổi. Bạn chỉ có thể mở khóa thêm tài nguyên vào phần slot trống.');
                    err.code = 'QUOTA_SELECTION_LOCKED';
                    throw err;
                }
            }
            const reqRoomSet = new Set(reqRoomIds);
            for (const r of currentActiveRooms) {
                if (!reqRoomSet.has(r.id)) {
                    const err = createError(403, 'Không thể khóa lại phòng đang hoạt động để hoán đổi. Bạn chỉ có thể mở khóa thêm phòng vào phần slot trống.');
                    err.code = 'QUOTA_SELECTION_LOCKED';
                    throw err;
                }
            }
        }

        const lockedBuildingIds = buildingIds.filter((id) => !reqBuildingSet.has(id));
        const reqRoomSet = new Set(reqRoomIds);
        const lockedRoomIds = rooms.map((r) => r.id).filter((id) => !reqRoomSet.has(id));

        if (reqBuildingIds.length > 0) {
            await Building.update({ isPlanLocked: false }, { where: { id: { [Op.in]: reqBuildingIds } }, ...txOpt });
        }
        if (lockedBuildingIds.length > 0) {
            await Building.update({ isPlanLocked: true }, { where: { id: { [Op.in]: lockedBuildingIds } }, ...txOpt });
        }
        if (reqRoomIds.length > 0) {
            await Room.update({ isPlanLocked: false }, { where: { id: { [Op.in]: reqRoomIds } }, ...txOpt });
        }
        if (lockedRoomIds.length > 0) {
            await Room.update({ isPlanLocked: true }, { where: { id: { [Op.in]: lockedRoomIds } }, ...txOpt });
        }

        await User.update({ quotaSelectionLocked: true }, { where: { id: userId }, ...txOpt });
        await userCache.del(userId);

        return {
            activeBuildingIds: reqBuildingIds,
            activeRoomIds: reqRoomIds,
            quotaSelectionLocked: true,
        };
    });
};

/**
 * Lấy trạng thái hạn mức & danh sách tài nguyên bị khóa cho Frontend hiển thị Banner & Modal chọn.
 */
const getQuotaStatusForUser = async (userId) => {
    const user = toPlain(await User.findByPk(userId, { attributes: ['id', 'plan', 'planExpiresAt', 'quotaSelectionLocked'] }));
    if (!user) throw createError(404, 'Không tìm thấy tài khoản chủ nhà');

    const planName = String(user.plan || 'free').toLowerCase();
    const plan = toPlain(await Plan.findOne({ where: { name: planName } })) || {
        name: 'free',
        maxBuildings: 1,
        maxRoomsPerBuilding: 5,
    };

    const buildings = ((await Building.findAll({
        where: { landlordId: userId },
        attributes: ['id', 'name', 'address', 'isPlanLocked', 'createdAt'],
        order: [['id', 'ASC']],
    })) || []).map(toPlain);

    const buildingIds = buildings.map((b) => b.id);
    const rooms = buildingIds.length > 0
        ? ((await Room.findAll({
            where: { buildingId: { [Op.in]: buildingIds } },
            attributes: ['id', 'roomNumber', 'buildingId', 'status', 'price', 'isPlanLocked', 'createdAt'],
            order: [['id', 'ASC']],
        })) || []).map(toPlain)
        : [];

    const maxBuildings = isUnlimited(plan.maxBuildings) ? -1 : Number(plan.maxBuildings);
    const maxRoomsPerBuilding = isUnlimited(plan.maxRoomsPerBuilding) ? -1 : Number(plan.maxRoomsPerBuilding);

    const activeBuildings = buildings.filter((b) => !b.isPlanLocked);
    const lockedBuildings = buildings.filter((b) => b.isPlanLocked);
    const lockedRooms = rooms.filter((r) => r.isPlanLocked);

    const hasBuildingSlot = maxBuildings !== -1 && activeBuildings.length < maxBuildings && lockedBuildings.length > 0;
    const hasRoomSlot = maxRoomsPerBuilding !== -1 && activeBuildings.some((b) => {
        const bRooms = rooms.filter((r) => r.buildingId === b.id);
        return bRooms.filter((r) => !r.isPlanLocked).length < maxRoomsPerBuilding && bRooms.some((r) => r.isPlanLocked);
    });

    const isOverQuota = lockedBuildings.length > 0 || lockedRooms.length > 0;
    const canModifySelection = isOverQuota && (!user.quotaSelectionLocked || hasBuildingSlot || hasRoomSlot);

    return {
        plan: planName,
        maxBuildings,
        maxRoomsPerBuilding,
        quotaSelectionLocked: Boolean(user.quotaSelectionLocked),
        isOverQuota,
        canModifySelection,
        hasBuildingSlot,
        hasRoomSlot,
        buildings: buildings.map((b) => ({
            ...b,
            rooms: rooms.filter((r) => r.buildingId === b.id),
        })),
    };
};

module.exports = {
    reconcileQuotaLocksForUser,
    applyUserQuotaSelection,
    getQuotaStatusForUser,
    assertBuildingNotPlanLocked,
    assertRoomNotPlanLocked,
    assertRoomAndBuildingNotPlanLocked,
};
