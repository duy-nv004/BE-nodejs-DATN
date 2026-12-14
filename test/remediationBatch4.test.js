const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

describe('Batch 4 TDD: State Machine, Soft-Hold, Invoice & Cron Reliability', () => {
    it('[P2-01] renewContract kiểm tra pendingRenewals bên trong transaction với lock Room', () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/services/contractService.js'), 'utf8');
        const renewFn = src.slice(src.indexOf('exports.renewContract'), src.indexOf('exports.notifyExpiringContracts'));
        const txIdx = renewFn.indexOf('sequelize.transaction');
        const pendingIdx = renewFn.indexOf('pendingRenewals');
        assert.ok(txIdx !== -1 && pendingIdx > txIdx, 'pendingRenewals phải kiểm tra bên trong sequelize.transaction');
        assert.match(renewFn, /Room\.findByPk\([^)]*lock:/, 'Phải khóa dòng Room bằng FOR UPDATE trong renewContract');
    });

    it('[P2-01] createContract kiểm tra giữ chỗ 15p (RoomBooking pending holdExpiresAt > now) khi phòng empty', () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/services/contractService.js'), 'utf8');
        const createFn = src.slice(src.indexOf('exports.createContract'), src.indexOf('exports.signContractByTenant'));
        assert.match(createFn, /holdExpiresAt/, 'createContract phải kiểm tra RoomBooking.holdExpiresAt còn hạn');
    });

    it('[P2-02] markBookingTransferred từ chối booking đã cancelled hoặc hết hạn giữ chỗ', async () => {
        const RoomBooking = require('../src/models/RoomBooking');
        const bookingService = require('../src/services/bookingService');
        const origFindByPk = RoomBooking.findByPk;

        RoomBooking.findByPk = async () => ({
            id: 10,
            type: 'deposit',
            status: 'cancelled',
            paymentStatus: 'unpaid',
            lookupToken: 'tok-abc-123456',
            holdExpiresAt: new Date(Date.now() + 600000),
            room: { id: 1, roomNumber: '101' }
        });

        try {
            await assert.rejects(
                () => bookingService.markBookingTransferred(10, 'tok-abc-123456'),
                (err) => err.statusCode === 400 || err.statusCode === 409
            );
        } finally {
            RoomBooking.findByPk = origFindByPk;
        }
    });

    it('[P2-02] updateBookingStatus chặn hồi sinh booking cancelled/rejected và chặn deposit_paid cho viewing', () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/services/bookingService.js'), 'utf8');
        const fnSrc = src.slice(src.indexOf('exports.updateBookingStatus'), src.indexOf('exports.releaseExpiredBookingHolds'));
        assert.match(fnSrc, /rejected.*cancelled|cancelled.*rejected/, 'Phải chặn chuyển từ trạng thái đã hủy/từ chối');
        assert.match(fnSrc, /type\s*!==\s*'deposit'|type\s*===\s*'viewing'/, 'Phải chặn đặt deposit_paid cho lịch xem phòng (viewing)');
    });

    it('[P2-03] updatePaymentStatus bắt buộc cancelReason khi hoàn tác hóa đơn partial SePay & deleteInvoice không dùng Op.like lỏng', () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/services/invoiceService.js'), 'utf8');
        const updateFn = src.slice(src.indexOf('exports.updatePaymentStatus'), src.indexOf('const ownedRoomInclude'));
        assert.match(updateFn, /Number\(invoice\.paidAmount/, 'Phải kiểm tra paidAmount > 0 cho hóa đơn partial SePay');

        const deleteFn = src.slice(src.indexOf('exports.deleteInvoice'), src.indexOf('exports.getRevenueStats'));
        assert.equal(deleteFn.includes("`%HD ${invoice.id}%`"), false, 'Không được dùng Op.like lỏng %HD ${invoice.id}%');
    });

    it('[P2-04] cronWorker.js bọc .catch() trên setInterval & checkLimit dọn file khi 403', () => {
        const cronSrc = fs.readFileSync(path.join(__dirname, '../src/jobs/cronWorker.js'), 'utf8');
        const intervalLines = cronSrc.split('\n').filter((l) => l.includes('setInterval('));
        assert.equal(intervalLines.length, 4);
        for (const line of intervalLines) {
            assert.match(line, /\.catch\(/, `Dòng setInterval phải bắt lỗi: ${line}`);
        }

        const checkLimitSrc = fs.readFileSync(path.join(__dirname, '../src/middleware/checkLimit.js'), 'utf8');
        const checkRoomFn = checkLimitSrc.slice(checkLimitSrc.indexOf('const checkRoomLimit'), checkLimitSrc.indexOf('const checkAILimit'));
        assert.match(checkRoomFn, /req\.files|cleanup/, 'checkRoomLimit phải dọn req.files khi từ chối 403/400/404');
    });
});
