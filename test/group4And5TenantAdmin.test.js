const test = require('node:test');
const assert = require('node:assert/strict');

const supportService = require('../src/services/supportService');
const adminService = require('../src/services/adminService');
const SupportRequest = require('../src/models/SupportRequest');
const User = require('../src/models/User');
const Role = require('../src/models/Role');
const AdminLog = require('../src/models/AdminLog');
const RefreshToken = require('../src/models/RefreshToken');
const notificationService = require('../src/services/notificationService');
const sseService = require('../src/services/sseService');
const userCache = require('../src/utils/userCache');

test('Nhóm 4: supportService.updateRequestStatus bắn SSE support_status_updated cho tenantId', async () => {
  const sseCalls = [];
  const mockRequest = {
    id: 77,
    tenantId: 12,
    status: 'pending',
    description: 'Bị rò nước bồn rửa',
    room: { id: 3, building: { landlordId: 2 } },
  };

  const origFindOne = SupportRequest.findOne;
  const origUpdate = SupportRequest.update;
  const origNotif = notificationService.createNotification;
  const origSse = sseService.sendToUser;

  SupportRequest.findOne = async () => mockRequest;
  SupportRequest.update = async () => [1];
  notificationService.createNotification = async () => ({});
  sseService.sendToUser = (uid, event, data) => {
    sseCalls.push({ uid, event, data });
  };

  try {
    await supportService.updateRequestStatus(2, 77, { status: 'in_progress', skipTelegram: true });
    assert.equal(sseCalls.some((c) => c.uid === 12 && c.event === 'support_status_updated'), true);
  } finally {
    SupportRequest.findOne = origFindOne;
    SupportRequest.update = origUpdate;
    notificationService.createNotification = origNotif;
    sseService.sendToUser = origSse;
  }
});

test('Nhóm 5: adminService.getSystemStats recentActivity trả về kèm trường action', async () => {
  const User = require('../src/models/User');
  const Plan = require('../src/models/Plan');
  const Role = require('../src/models/Role');
  const AdminLog = require('../src/models/AdminLog');
  const cacheHelper = require('../src/utils/cacheHelper');
  const origGetOrSet = cacheHelper.getOrSet;
  const origRoleFind = Role.findOne;
  const origPlanFindAll = Plan.findAll;
  const origUserCount = User.count;
  const origUserFindAll = User.findAll;
  const origAdminLogFindAll = AdminLog.findAll;

  cacheHelper.getOrSet = async (_k, _ttl, fn) => fn();
  Role.findOne = async () => ({ id: 2, name: 'landlord' });
  Plan.findAll = async () => [];
  User.count = async () => 1;
  User.findAll = async () => [];
  AdminLog.findAll = async () => ([
    { action: 'LOCK_USER', description: 'Khóa test', createdAt: new Date(), admin: { name: 'Admin' } },
  ]);

  try {
    const stats = await adminService.getSystemStats();
    assert.equal(stats.recentActivity[0].action, 'LOCK_USER');
  } finally {
    cacheHelper.getOrSet = origGetOrSet;
    Role.findOne = origRoleFind;
    Plan.findAll = origPlanFindAll;
    User.count = origUserCount;
    User.findAll = origUserFindAll;
    AdminLog.findAll = origAdminLogFindAll;
  }
});

test('Nhóm 5: updateLandlordStatus khi khóa tài khoản thu hồi luôn RefreshToken trong DB', async () => {
  let refreshRevoked = false;
  const mockLandlord = {
    id: 20,
    name: 'Chủ trọ',
    email: 'll20@example.com',
    status: 'active',
    tokenVersion: 0,
    roleData: { name: 'landlord' },
    async save() { return this; },
  };

  const origUserFind = User.findByPk;
  const origCacheDel = userCache.del;
  const origAdminLog = AdminLog.create;
  const origRefreshUpdate = RefreshToken.update;
  const Building = require('../src/models/Building');
  const origBuildingFind = Building.findAll;

  User.findByPk = async () => mockLandlord;
  userCache.del = async () => {};
  AdminLog.create = async () => ({});
  Building.findAll = async () => [];
  RefreshToken.update = async (values) => {
    if (values.isRevoked === true) refreshRevoked = true;
    return [1];
  };

  try {
    await adminService.updateLandlordStatus(20, 'locked', 1, { reason: 'Vi phạm chính sách' });
    assert.equal(refreshRevoked, true);
  } finally {
    User.findByPk = origUserFind;
    userCache.del = origCacheDel;
    AdminLog.create = origAdminLog;
    RefreshToken.update = origRefreshUpdate;
    Building.findAll = origBuildingFind;
  }
});
