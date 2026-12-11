const meterService = require('../services/meterService');
const { sendError } = require('../utils/errors');

exports.updateRoomReadings = async (req, res) => {
    try {
        const result = await meterService.updateRoomReadings(req.user.id, req.body);
        res.status(201).json({
            message: "Đã cập nhật chỉ số điện và nước thành công",
            data: result
        });
    } catch (err) {
        sendError(res, err);
    }
};

exports.checkMeterAnomaly = async (req, res) => {
    try {
        const { roomId, electricityValue, waterValue, period } = req.body;
        const result = await meterService.checkMeterAnomaly(
            roomId,
            { electricityValue, waterValue, period },
            { landlordId: req.user?.id }
        );
        res.status(200).json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.notifyTenantsMeterReading = async (req, res) => {
    try {
        const result = await meterService.notifyTenantsMeterReading(req.user.id, req.body || {});
        res.status(200).json({
            message: `Đã gửi nhắc chốt số qua Telegram cho ${result.sentCount} phòng (${result.skippedCount} phòng chưa liên kết Telegram).`,
            ...result
        });
    } catch (err) {
        sendError(res, err);
    }
};
