const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

describe('Batch 5 TDD: SQL Pagination, N+1 Elimination & Auth/Plan Performance', () => {
    it('[P3-02] invoiceService.listInvoices hỗ trợ SQL limit/offset khi truyền page/limit', async () => {
        const Invoice = require('../src/models/Invoice');
        const invoiceService = require('../src/services/invoiceService');
        const origFindAll = Invoice.findAll;
        let capturedOpts = null;

        Invoice.findAll = async (opts) => {
            capturedOpts = opts;
            return [];
        };

        try {
            await invoiceService.listInvoices(1, { page: 2, limit: 25 });
            assert.equal(capturedOpts?.limit, 25);
            assert.equal(capturedOpts?.offset, 25);
        } finally {
            Invoice.findAll = origFindAll;
        }
    });

    it('[P3-02] buildingService.getRooms hỗ trợ lightweight=true để bỏ qua join Invoice/MeterReading', () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/services/buildingService.js'), 'utf8');
        const fnSrc = src.slice(src.indexOf('exports.getRooms'), src.indexOf('exports.updateRoom'));
        assert.match(fnSrc, /lightweight/, 'getRooms phải hỗ trợ tùy chọn lightweight');
    });

    it('[P3-03] notifyExpiringContracts và remindOverdueInvoices batch-fetch Notification.findAll khi DB khả dụng', async () => {
        const Contract = require('../src/models/Contract');
        const Notification = require('../src/models/Notification');
        const contractService = require('../src/services/contractService');
        const origContractFindAll = Contract.findAll;
        const origNotifFindAll = Notification.findAll;
        const origNotifFindOne = Notification.findOne;
        let findAllCalls = 0;
        let findOneCalls = 0;

        Contract.findAll = async () => ([
            { id: 1, endDate: '2026-12-20', tenantId: 10, room: { roomNumber: '101', building: { landlordId: 2 } } },
            { id: 2, endDate: '2026-12-21', tenantId: 11, room: { roomNumber: '102', building: { landlordId: 2 } } }
        ]);
        Notification.findAll = async () => {
            findAllCalls++;
            return [{ relatedId: 1 }, { relatedId: 2 }];
        };
        Notification.findOne = async () => {
            findOneCalls++;
            return null;
        };

        try {
            const count = await contractService.notifyExpiringContracts();
            assert.equal(count, 0);
            assert.equal(findAllCalls, 1, 'Phải gọi Notification.findAll đúng 1 lần');
            assert.equal(findOneCalls, 0, 'Không được gọi Notification.findOne trong vòng lặp');
        } finally {
            Contract.findAll = origContractFindAll;
            Notification.findAll = origNotifFindAll;
            Notification.findOne = origNotifFindOne;
        }
    });

    it('[P3-03] telegramController tenant_invoice batch-fetch Invoice.findAll thay vì Invoice.findOne trong vòng lặp', () => {
        const tgSrc = fs.readFileSync(path.join(__dirname, '../src/controllers/telegramController.js'), 'utf8');
        const startIdx = tgSrc.indexOf('callbackData === "tenant_invoice"');
        const endIdx = tgSrc.indexOf('callbackData === "tenant_contract"', startIdx);
        const section = tgSrc.slice(startIdx, endIdx);
        assert.ok(startIdx !== -1 && endIdx > startIdx, 'Phải tìm thấy handler tenant_invoice');
        assert.equal(section.includes('Invoice.findOne'), false, 'tenant_invoice không được gọi Invoice.findOne trong vòng lặp');
        assert.match(section, /Invoice\.findAll/, 'tenant_invoice phải dùng Invoice.findAll');
    });

    it('[P3-04] authMiddleware bỏ qua syncExpiredPlan cho gói free hoặc không có planExpiresAt', () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/middleware/authMiddleware.js'), 'utf8');
        assert.match(src, /planExpiresAt/, 'authMiddleware phải kiểm tra planExpiresAt trước khi gọi syncExpiredPlan');
    });

    it('[P3-04] adminService.updatePlan chạy reconcileQuotaLocksForUser theo batch Promise.all', () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/services/adminService.js'), 'utf8');
        const fnSrc = src.slice(src.indexOf('exports.updatePlan'), src.indexOf('exports.getAdminLogs'));
        assert.match(fnSrc, /Promise\.all/, 'updatePlan phải chạy reconcileQuotaLocksForUser song song theo batch');
    });
});
