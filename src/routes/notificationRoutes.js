const express = require('express');
const router = express.Router();
const { 
  getNotifications, 
  markAsRead, 
  markAllAsRead,
  streamNotifications
} = require('../controllers/notificationController');
const { protect, protectSse } = require('../middleware/authMiddleware');

// Route SSE hỗ trợ query token vì EventSource không gửi được Authorization header
router.get('/stream', protectSse, streamNotifications);

// Bảo vệ các tuyến đường REST thông báo bằng header Authorization chuẩn
router.use(protect);

router.get('/', getNotifications);
router.put('/read-all', markAllAsRead);
router.put('/:id/read', markAsRead);

module.exports = router;
