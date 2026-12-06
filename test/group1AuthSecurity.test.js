const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-key';

const authMiddleware = require('../src/middleware/authMiddleware');
const authService = require('../src/services/authService');
const User = require('../src/models/User');
const userCache = require('../src/utils/userCache');

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test('Nhóm 1: protect không chấp nhận JWT qua req.query.token, chỉ protectSse mới chấp nhận', async () => {
  const token = jwt.sign({ id: 999, tokenVersion: 0 }, process.env.JWT_SECRET);
  const origCacheGet = userCache.get;
  userCache.get = async () => ({ id: 999, status: 'active', roleData: { name: 'tenant' } });

  try {
    const req = { headers: {}, query: { token } };
    const res = createMockRes();
    let nextCalled = false;
    await authMiddleware.protect(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);

    assert.equal(typeof authMiddleware.protectSse, 'function');
    const reqSse = { headers: {}, query: { token } };
    const resSse = createMockRes();
    let nextSseCalled = false;
    await authMiddleware.protectSse(reqSse, resSse, () => { nextSseCalled = true; });
    assert.equal(nextSseCalled, true);
  } finally {
    userCache.get = origCacheGet;
  }
});

test('Nhóm 1: resetPassword vô hiệu hóa OTP sau 5 lần nhập sai liên tiếp', async () => {
  const crypto = require('node:crypto');
  const validOtp = '123456';
  const mockUser = {
    id: 1,
    email: 'test@example.com',
    resetPasswordToken: crypto.createHash('sha256').update(validOtp).digest('hex'),
    resetPasswordExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
    resetPasswordAttempts: 0,
    tokenVersion: 0,
    async save() { return this; },
  };

  const origFindOne = User.findOne;
  User.findOne = async () => mockUser;
  try {
    for (let i = 1; i <= 5; i += 1) {
      await assert.rejects(
        () => authService.resetPassword({ email: 'test@example.com', otp: '000000', newPassword: 'newpass123' }),
        (err) => err.statusCode === 400
      );
    }
    assert.equal(mockUser.resetPasswordToken, null);
    assert.equal(mockUser.resetPasswordExpiresAt, null);
  } finally {
    User.findOne = origFindOne;
  }
});
