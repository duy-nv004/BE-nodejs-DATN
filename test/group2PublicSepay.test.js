const test = require('node:test');
const assert = require('node:assert/strict');

const sepayService = require('../src/services/sepayService');
const bookingService = require('../src/services/bookingService');
const RoomBooking = require('../src/models/RoomBooking');
const Room = require('../src/models/Room');
const DepositRecord = require('../src/models/DepositRecord');
const SePayEvent = require('../src/models/SePayEvent');
const AdminLog = require('../src/models/AdminLog');
const notificationService = require('../src/services/notificationService');
const sseService = require('../src/services/sseService');

test('Nhóm 2 (Phương án A): SePay chuyển cọc cho đơn đã cancelled/rejected đánh dấu deposit_conflict và tạo DepositRecord', async () => {
  const mockBooking = {
    id: 88,
    roomId: 10,
    landlordId: 2,
    tenantId: 5,
    guestName: 'Nguyen Van A',
    guestPhone: '0912345678',
    depositAmount: 1000000,
    status: 'cancelled',
    paymentStatus: 'unpaid',
    room: { id: 10, roomNumber: '101', status: 'empty', building: { landlordId: 2 } },
    async save() { return this; },
  };

  let createdDeposit = null;
  let notifiedTenant = false;
  const origSePayCreate = SePayEvent.create;
  const origBookingFind = RoomBooking.findByPk;
  const origDepositCreate = DepositRecord.create;
  const origAdminLogCreate = AdminLog.create;
  const origCreateNotif = notificationService.createNotification;
  const origSse = sseService.sendToUser;

  SePayEvent.create = async (data) => ({ ...data, async save() { return this; }, async destroy() {} });
  RoomBooking.findByPk = async () => mockBooking;
  DepositRecord.create = async (data) => { createdDeposit = data; return data; };
  AdminLog.create = async () => ({});
  notificationService.createNotification = async (uid) => {
    if (uid === 5) notifiedTenant = true;
    return {};
  };
  sseService.sendToUser = () => {};

  try {
    const res = await sepayService.processWebhookPayload({
      id: 'tx-cancelled-88',
      transferType: 'in',
      transferAmount: 1000000,
      content: 'COC 88 LL 2',
    });

    assert.equal(res.success, false);
    assert.equal(res.conflict, true);
    assert.equal(mockBooking.status, 'deposit_conflict');
    assert.equal(mockBooking.paymentStatus, 'paid');
    assert.ok(createdDeposit, 'Phải tạo DepositRecord để theo dõi hoàn tiền');
    assert.equal(createdDeposit.bookingId, 88);
    assert.equal(notifiedTenant, true);
  } finally {
    SePayEvent.create = origSePayCreate;
    RoomBooking.findByPk = origBookingFind;
    DepositRecord.create = origDepositCreate;
    AdminLog.create = origAdminLogCreate;
    notificationService.createNotification = origCreateNotif;
    sseService.sendToUser = origSse;
  }
});

test('Nhóm 2: SePay giao dịch tiền ra (transferType=out) không ghi SePayEvent là PROCESSED/OK', async () => {
  let savedEvent = null;
  const origSePayCreate = SePayEvent.create;
  SePayEvent.create = async (data) => {
    savedEvent = { ...data, async save() { return this; }, async destroy() {} };
    return savedEvent;
  };
  try {
    const res = await sepayService.processWebhookPayload({
      id: 'tx-out-1',
      transferType: 'out',
      transferAmount: 500000,
      content: 'RUT TIEN',
    });
    assert.equal(res.success, true);
    if (savedEvent) {
      assert.notEqual(savedEvent.status, 'PROCESSED');
    }
  } finally {
    SePayEvent.create = origSePayCreate;
  }
});

test('Nhóm 2: BOOKING_DEPOSIT_UNDERPAID thông báo cho cả tenantId', async () => {
  const notifiedUsers = [];
  const sseUsers = [];
  const mockBooking = {
    id: 89,
    roomId: 10,
    landlordId: 2,
    tenantId: 5,
    depositAmount: 1500000,
    status: 'pending',
    paymentStatus: 'unpaid',
    room: { id: 10, roomNumber: '101', status: 'empty', building: { landlordId: 2 } },
  };
  const origSePayCreate = SePayEvent.create;
  const origBookingFind = RoomBooking.findByPk;
  const origCreateNotif = notificationService.createNotification;
  const origSse = sseService.sendToUser;

  SePayEvent.create = async (data) => ({ ...data, async save() { return this; }, async destroy() {} });
  RoomBooking.findByPk = async () => mockBooking;
  notificationService.createNotification = async (uid) => { notifiedUsers.push(uid); return {}; };
  sseService.sendToUser = (uid) => { sseUsers.push(uid); };

  try {
    const res = await sepayService.processWebhookPayload({
      id: 'tx-underpaid-89',
      transferType: 'in',
      transferAmount: 500000,
      content: 'COC 89 LL 2',
    });
    assert.equal(res.type, 'BOOKING_DEPOSIT_UNDERPAID');
    assert.equal(notifiedUsers.includes(2), true);
    assert.equal(notifiedUsers.includes(5), true);
    assert.equal(sseUsers.includes(5), true);
  } finally {
    SePayEvent.create = origSePayCreate;
    RoomBooking.findByPk = origBookingFind;
    notificationService.createNotification = origCreateNotif;
    sseService.sendToUser = origSse;
  }
});

test('Nhóm 2: getPublicRooms lọc chủ trọ đang active', async () => {
  let capturedOpts = null;
  const origRoomFindAll = Room.findAll;
  Room.findAll = async (opts) => {
    capturedOpts = opts;
    return [];
  };
  try {
    await bookingService.getPublicRooms({});
    const buildingInc = capturedOpts.include.find((i) => i.as === 'building');
    const landlordInc = buildingInc.include.find((i) => i.as === 'landlord');
    assert.equal(landlordInc.required, true);
    assert.deepEqual(landlordInc.where, { status: 'active' });
  } finally {
    Room.findAll = origRoomFindAll;
  }
});
