const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

describe('Batch 3 TDD: SePay Idempotency, AI/Chat Quota & Refresh/ATO', () => {
    it('[P1-03] sepayService giữ SePayEvent (FAILED) khi lỗi xảy ra sau commit DB', () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/services/sepayService.js'), 'utf8');
        assert.match(src, /stateCommitted|onStateCommitted/, 'processWebhookPayload phải theo dõi stateCommitted sau khi transaction commit');
    });

    it('[P1-05] checkLimit.js gọi userCache.del(userId) trong consumeAILimit và consumeChatLimit', () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/middleware/checkLimit.js'), 'utf8');
        const aiSection = src.slice(src.indexOf('const consumeAILimit'), src.indexOf('const consumeChatLimit'));
        const chatSection = src.slice(src.indexOf('const consumeChatLimit'));
        assert.match(aiSection, /userCache\.del/, 'consumeAILimit phải xóa userCache');
        assert.match(chatSection, /userCache\.del/, 'consumeChatLimit phải xóa userCache');
        assert.match(chatSection, /Op\.lt/, 'consumeChatLimit phải cập nhật nguyên tử với Op.lt');
    });

    it('[P1-05] chatController.execute từ chối 403 nếu actionId thuộc về user khác hoặc sai tool', async () => {
        const chatService = require('../src/services/chatService');
        const chatController = require('../src/controllers/chatController');
        assert.equal(typeof chatService.registerPendingAction, 'function', 'Phải có registerPendingAction');

        await chatService.registerPendingAction('act-owner-1', { userId: 10, tool: 'create_room', params: { roomNumber: '101' } });

        const res = {
            statusCode: null,
            body: null,
            status(c) { this.statusCode = c; return this; },
            json(b) { this.body = b; return this; }
        };
        await chatController.execute(
            { user: { id: 99, roleData: { name: 'landlord' } }, body: { actionId: 'act-owner-1', tool: 'create_room', params: { roomNumber: '101' } } },
            res
        );
        assert.equal(res.statusCode, 403);
    });

    it('[P1-06] authService.refreshSession dùng atomic RefreshToken.update với isRevoked: false', async () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/services/authService.js'), 'utf8');
        const fnSrc = src.slice(src.indexOf('exports.refreshSession'), src.indexOf('exports.logoutUser'));
        assert.match(fnSrc, /RefreshToken\.update\(/, 'Phải dùng RefreshToken.update nguyên tử');
        assert.match(fnSrc, /isRevoked:\s*false/, 'Điều kiện update phải có isRevoked: false');
    });

    it('[P1-06] findOrProvisionTenant không tự ý gán ownerId cho tài khoản tenant có sẵn khi đặt lịch công khai', () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/services/bookingService.js'), 'utf8');
        const fnSrc = src.slice(src.indexOf('const findOrProvisionTenant'), src.indexOf('exports.createPublicBooking'));
        assert.match(fnSrc, /authenticatedUserId\s*&&\s*Number\(authenticatedUserId\)\s*===\s*Number\(tenant\.id\)/, 'Chỉ gán ownerId khi chính chủ đã đăng nhập xác thực');
    });
});
