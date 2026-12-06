const test = require('node:test');
const assert = require('node:assert/strict');

const sseService = require('../src/services/sseService');
const User = require('../src/models/User');
const Room = require('../src/models/Room');
const Plan = require('../src/models/Plan');
const DepositRecord = require('../src/models/DepositRecord');
const { toolsForUser } = require('../src/services/chatTools');

test('Nhóm 6: sseService dọn client chết khi res.write lỗi trong dispatchToLocalUser', () => {
  const uid = 987654;
  const mockReq = { on() {} };
  let failNext = false;
  const mockRes = {
    writeHead() {},
    flushHeaders() {},
    write() {
      if (failNext) throw new Error('socket closed');
    },
  };

  sseService.addClient(uid, mockReq, mockRes);
  assert.equal(sseService.getClientCount(uid), 1);

  failNext = true;
  sseService.sendToUser(uid, 'test_evt', { ok: true });
  assert.equal(sseService.getClientCount(uid), 0);
});

test('Nhóm 6: User model khai báo đủ chatUseCountThisMonth, lastChatUseMonth, resetPasswordAttempts', () => {
  assert.ok(User.rawAttributes.chatUseCountThisMonth, 'Thiếu chatUseCountThisMonth trong User.js');
  assert.ok(User.rawAttributes.lastChatUseMonth, 'Thiếu lastChatUseMonth trong User.js');
  assert.ok(User.rawAttributes.resetPasswordAttempts, 'Thiếu resetPasswordAttempts trong User.js');
});

test('Nhóm 6: Các cột tiền tệ chính nâng lên DECIMAL(15, 2)', () => {
  assert.equal(Room.rawAttributes.price.type._precision, 15);
  assert.equal(Plan.rawAttributes.price.type._precision, 15);
  assert.equal(DepositRecord.rawAttributes.amount.type._precision, 15);
});

test('Nhóm 6: chatTools create_support_request mô tả đúng yêu cầu roomId khi thuê nhiều phòng', () => {
  const specs = toolsForUser({ roleData: { name: 'tenant' } });
  const spec = specs.find((t) => t.function?.name === 'create_support_request');
  const desc = spec.function.parameters.properties.roomId.description;
  assert.equal(desc.includes('bỏ trống = phòng đầu tiên'), false);
});
