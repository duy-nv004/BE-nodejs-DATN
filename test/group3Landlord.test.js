const test = require('node:test');
const assert = require('node:assert/strict');

const authController = require('../src/controllers/authController');
const buildingService = require('../src/services/buildingService');
const authService = require('../src/services/authService');
const planQuotaService = require('../src/services/planQuotaService');
const userCache = require('../src/utils/userCache');
const Plan = require('../src/models/Plan');
const PlanUpgradeRequest = require('../src/models/PlanUpgradeRequest');
const User = require('../src/models/User');
const Building = require('../src/models/Building');
const Contract = require('../src/models/Contract');
const RefreshToken = require('../src/models/RefreshToken');
const Role = require('../src/models/Role');
const notificationService = require('../src/services/notificationService');

test('Nhóm 3: upgradeRequest về gói free phải gọi reconcileQuotaLocksForUser và userCache.del', async () => {
  let quotaReconciled = false;
  let cacheDeleted = false;
  const mockUser = {
    id: 10,
    name: 'Landlord',
    email: 'll@example.com',
    phone: '0912345678',
    plan: 'pro',
    planExpiresAt: new Date(Date.now() + 86400000),
    billingCycle: 'monthly',
    planSource: 'sepay',
    async save() { return this; },
  };

  const origPlanFind = Plan.findOne;
  const origUserFind = User.findByPk;
  const origReqUpdate = PlanUpgradeRequest.update;
  const origNotif = notificationService.createNotification;
  const origReconcile = planQuotaService.reconcileQuotaLocksForUser;
  const origCacheDel = userCache.del;

  Plan.findOne = async () => ({ name: 'free' });
  User.findByPk = async () => mockUser;
  PlanUpgradeRequest.update = async () => [0];
  notificationService.createNotification = async () => ({});
  planQuotaService.reconcileQuotaLocksForUser = async (uid, planName) => {
    if (uid === 10 && planName === 'free') quotaReconciled = true;
  };
  userCache.del = async (uid) => {
    if (uid === 10) cacheDeleted = true;
  };

  try {
    let jsonBody = null;
    await authController.upgradeRequest(
      { user: { id: 10, roleData: { name: 'landlord' } }, body: { planName: 'free' } },
      { status() { return this; }, json(b) { jsonBody = b; } }
    );
    assert.equal(mockUser.plan, 'free');
    assert.equal(mockUser.billingCycle, null);
    assert.equal(quotaReconciled, true);
    assert.equal(cacheDeleted, true);
    assert.equal(jsonBody.pending, false);
  } finally {
    Plan.findOne = origPlanFind;
    User.findByPk = origUserFind;
    PlanUpgradeRequest.update = origReqUpdate;
    notificationService.createNotification = origNotif;
    planQuotaService.reconcileQuotaLocksForUser = origReconcile;
    userCache.del = origCacheDel;
  }
});

test('Nhóm 3: createRoom từ chối nếu tòa nhà đang bị isPlanLocked', async () => {
  const origBuildingFind = Building.findOne;
  Building.findOne = async () => ({ id: 1, landlordId: 10, isPlanLocked: true });
  try {
    await assert.rejects(
      () => buildingService.createRoom(10, { buildingId: 1, roomNumber: '101', price: 2000000 }),
      (err) => err.statusCode === 403
    );
  } finally {
    Building.findOne = origBuildingFind;
  }
});

test('Nhóm 3: createTenant cập nhật ownerId khi tenant cũ không còn hợp đồng ở chủ nhà khác', async () => {
  const mockExisting = {
    id: 50,
    phone: '0987654321',
    roleId: 3,
    ownerId: 99,
    async save() { return this; },
  };
  const origUserFindOne = User.findOne;
  const origRoleFind = Role.findByPk;
  const origContractCount = Contract.count;

  User.findOne = async () => mockExisting;
  Role.findByPk = async () => ({ name: 'tenant' });
  Contract.count = async () => 0;

  try {
    const res = await authService.createTenant(10, {
      phone: '0987654321',
      password: 'password123',
      name: 'Khach Cu',
    });
    assert.equal(res.linkedExisting, true);
    assert.equal(mockExisting.ownerId, 10);
  } finally {
    User.findOne = origUserFindOne;
    Role.findByPk = origRoleFind;
    Contract.count = origContractCount;
  }
});

test('Nhóm 3: buildingService.resetTenantPassword đặt lại mật khẩu mặc định 123456, tăng tokenVersion và thu hồi RefreshToken', async () => {
  assert.equal(typeof buildingService.resetTenantPassword, 'function');

  const mockTenant = {
    id: 55,
    name: 'Tenant A',
    phone: '0911222333',
    ownerId: 10,
    tokenVersion: 1,
    password: 'old',
    roleData: { name: 'tenant' },
    async save() { return this; },
  };

  let revokedTokens = false;
  let clearedCache = false;
  const origUserFind = User.findOne;
  const origRefreshUpdate = RefreshToken.update;
  const origCacheDel = userCache.del;

  User.findOne = async () => mockTenant;
  RefreshToken.update = async () => { revokedTokens = true; return [1]; };
  userCache.del = async (uid) => { if (uid === 55) clearedCache = true; };

  try {
    const res = await buildingService.resetTenantPassword(10, 55);
    assert.equal(mockTenant.password, '123456');
    assert.equal(mockTenant.tokenVersion, 2);
    assert.equal(revokedTokens, true);
    assert.equal(clearedCache, true);
    assert.equal(res.defaultPassword, '123456');
  } finally {
    User.findOne = origUserFind;
    RefreshToken.update = origRefreshUpdate;
    userCache.del = origCacheDel;
  }
});
