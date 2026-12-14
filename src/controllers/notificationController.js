const notificationService = require('../services/notificationService');
const sseService = require('../services/sseService');
const { sendError } = require('../utils/errors');

exports.streamNotifications = (req, res) => {
    sseService.addClient(req.user.id, req, res);
};

exports.getNotifications = async (req, res) => {
    try {
        const notifications = await notificationService.getNotifications(req.user.id, req.query);
        res.json(notifications);
    } catch (err) {
        sendError(res, err);
    }
};

exports.markAsRead = async (req, res) => {
    try {
        const { id } = req.params;
        const notification = await notificationService.markAsRead(req.user.id, id);
        if (!notification) {
            return res.status(404).json({ message: "Không tìm thấy thông báo" });
        }
        res.json({ message: "Đã đánh dấu đã đọc", notification });
    } catch (err) {
        sendError(res, err);
    }
};

exports.markAllAsRead = async (req, res) => {
    try {
        const result = await notificationService.markAllAsRead(req.user.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};
