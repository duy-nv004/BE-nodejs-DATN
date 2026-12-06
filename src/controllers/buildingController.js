const fs = require('fs');
const buildingService = require('../services/buildingService');
const supportService = require('../services/supportService');
const { sendError } = require('../utils/errors');

const cleanupUploadedFiles = (files) => {
    for (const f of files || []) {
        if (f?.path) fs.unlink(f.path, () => {});
    }
};

// 1. TẠO TÒA NHÀ
exports.createBuilding = async (req, res) => {
    try {
        const result = await buildingService.createBuilding(req.user.id, req.body);
        res.status(201).json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 1b. CẬP NHẬT TÒA NHÀ
exports.updateBuilding = async (req, res) => {
    try {
        const result = await buildingService.updateBuilding(req.user.id, req.params.id, req.body);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 2. TẠO PHÒNG (hỗ trợ multipart kèm tối đa 5 ảnh)
exports.createRoom = async (req, res) => {
    try {
        const uploadedNames = Array.isArray(req.files) && req.files.length > 0
            ? req.files.map((f) => f.filename)
            : req.body?.images;
        const result = await buildingService.createRoom(req.user.id, {
            ...req.body,
            images: uploadedNames
        });
        res.status(201).json(result);
    } catch (err) {
        cleanupUploadedFiles(req.files);
        sendError(res, err);
    }
};

// 3. LẤY DANH SÁCH TÒA NHÀ
exports.getBuildings = async (req, res) => {
    try {
        const result = await buildingService.getBuildings(req.user.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 4. LẤY CHI TIẾT TÒA NHÀ
exports.getBuildingDetail = async (req, res) => {
    try {
        const result = await buildingService.getBuildingDetail(req.user.id, req.params.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 5. XÓA TÒA NHÀ
exports.deleteBuilding = async (req, res) => {
    try {
        const result = await buildingService.deleteBuilding(req.user.id, req.params.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 6. LẤY DANH SÁCH TOÀN BỘ PHÒNG
exports.getRooms = async (req, res) => {
    try {
        const result = await buildingService.getRooms(req.user.id, req.query);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 7. CẬP NHẬT PHÒNG (hỗ trợ multipart kèm ảnh mới + existingImages)
exports.updateRoom = async (req, res) => {
    try {
        const uploadedNames = Array.isArray(req.files) && req.files.length > 0
            ? req.files.map((f) => f.filename)
            : req.body?.images;
        const result = await buildingService.updateRoom(req.user.id, req.params.id, {
            ...req.body,
            images: uploadedNames
        });
        res.json(result);
    } catch (err) {
        cleanupUploadedFiles(req.files);
        sendError(res, err);
    }
};

// 8. XÓA PHÒNG
exports.deleteRoom = async (req, res) => {
    try {
        const result = await buildingService.deleteRoom(req.user.id, req.params.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 9. LẤY DANH SÁCH KHÁCH THUÊ
exports.getTenants = async (req, res) => {
    try {
        const result = await buildingService.getTenants(req.user.id, req.query);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 10. CẬP NHẬT KHÁCH THUÊ
exports.updateTenant = async (req, res) => {
    try {
        const result = await buildingService.updateTenant(req.user.id, req.params.id, req.body);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 11. XÓA KHÁCH THUÊ
exports.deleteTenant = async (req, res) => {
    try {
        const result = await buildingService.deleteTenant(req.user.id, req.params.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 12. CHỦ NHÀ XEM DANH SÁCH SỰ CỐ / BÁO HỎNG
exports.getLandlordSupportRequests = async (req, res) => {
    try {
        const result = await supportService.getLandlordRequests(req.user.id, req.query);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 13. CHỦ NHÀ CẬP NHẬT TRẠNG THÁI SỰ CỐ
exports.updateSupportRequestStatus = async (req, res) => {
    try {
        const result = await supportService.updateRequestStatus(req.user.id, req.params.id, req.body);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 14. CHỦ NHÀ CẬP NHẬT ĐƠN GIÁ DỊCH VỤ CHUNG CỦA TÒA NHÀ
exports.updateBuildingService = async (req, res) => {
    try {
        const result = await buildingService.updateBuildingService(req.user.id, req.params.id, req.body);
        res.json({ message: "Cập nhật đơn giá dịch vụ tòa nhà thành công!", service: result });
    } catch (err) {
        sendError(res, err);
    }
};

// 15. XEM TRẠNG THÁI HẠN MỨC GÓI & TÀI NGUYÊN ĐANG TẠM KHÓA
exports.getQuotaStatus = async (req, res) => {
    try {
        const result = await require('../services/planQuotaService').getQuotaStatusForUser(req.user.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// 16. CHỦ NHÀ CHỌN DANH SÁCH TÒA NHÀ / PHÒNG GIỮ LẠI KHI HẠ GÓI
exports.updateQuotaSelection = async (req, res) => {
    try {
        const result = await require('../services/planQuotaService').applyUserQuotaSelection(req.user.id, req.body);
        res.json({ message: "Đã cập nhật danh sách tòa nhà và phòng hoạt động!", ...result });
    } catch (err) {
        sendError(res, err);
    }
};

// 17. CHỦ NHÀ ĐẶT LẠI MẬT KHẨU VỀ MẶC ĐỊNH CHO KHÁCH THUÊ
exports.resetTenantPassword = async (req, res) => {
    try {
        const result = await buildingService.resetTenantPassword(req.user.id, req.params.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};