const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

describe('Batch 1 TDD: Schema, Migrations, Indexes & Quick Wins', () => {
    it('[P1-02] Invoice.paidAmount phải dùng DECIMAL(15, 2) để không tràn khi >= 100tr', () => {
        const Invoice = require('../src/models/Invoice');
        const paidAttr = Invoice.rawAttributes.paidAmount;
        assert.equal(paidAttr.type.key, 'DECIMAL');
        assert.equal(paidAttr.type._precision, 15);
        assert.equal(paidAttr.type._scale, 2);

        const migSrc = fs.readFileSync(path.join(__dirname, '../src/config/bootstrapMigrations.js'), 'utf8');
        assert.match(migSrc, /MODIFY COLUMN paidAmount DECIMAL\(15,\s*2\)/i);
    });

    it('[P2-05] User.plan phải là STRING(50) khớp với Plan.name và có migration tương ứng', () => {
        const User = require('../src/models/User');
        const planAttr = User.rawAttributes.plan;
        assert.equal(planAttr.type.key, 'STRING');

        const migSrc = fs.readFileSync(path.join(__dirname, '../src/config/bootstrapMigrations.js'), 'utf8');
        assert.match(migSrc, /ALTER TABLE Users MODIFY COLUMN plan VARCHAR\(50\)/i);
    });

    it('[P2-05] resetTenantPassword không cho chủ trọ cũ reset mật khẩu khi chỉ còn hợp đồng terminated', async () => {
        const User = require('../src/models/User');
        const Contract = require('../src/models/Contract');
        const buildingService = require('../src/services/buildingService');

        let capturedContractWhere = null;
        const origFindOne = User.findOne;
        const origCount = Contract.count;
        User.findOne = async () => ({
            id: 55,
            ownerId: 999,
            roleData: { name: 'tenant' }
        });
        Contract.count = async (opts) => {
            capturedContractWhere = opts?.where;
            return 0;
        };

        try {
            await assert.rejects(
                () => buildingService.resetTenantPassword(10, 55),
                (err) => err.statusCode === 403
            );
            assert.ok(capturedContractWhere, 'Phải truyền where vào Contract.count');
            assert.ok(capturedContractWhere.status, 'Phải lọc theo Contract.status (active/pending_tenant_signature)');
        } finally {
            User.findOne = origFindOne;
            Contract.count = origCount;
        }
    });

    it('[P3-01] bootstrapMigrations phải tạo đầy đủ các index truy vấn cao', () => {
        const migSrc = fs.readFileSync(path.join(__dirname, '../src/config/bootstrapMigrations.js'), 'utf8');
        const expectedIndexes = [
            'buildings_landlord_idx',
            'contracts_tenant_status_idx',
            'contracts_room_status_idx',
            'invoices_tenant_paid_idx',
            'invoices_contract_idx',
            'notifications_user_read_idx',
            'support_tenant_status_idx',
            'support_room_status_idx',
            'plan_upgrade_landlord_status_idx',
        ];
        for (const idxName of expectedIndexes) {
            assert.ok(migSrc.includes(idxName), `Thiếu index ${idxName} trong bootstrapMigrations.js`);
        }
    });

    it('[P4-01] chatTools query_failed_sepay đọc đúng events.items & events.total', async () => {
        const { CHAT_TOOLS } = require('../src/services/chatTools');
        const sepayTool = CHAT_TOOLS.query_failed_sepay;
        assert.ok(sepayTool, 'Phải có tool query_failed_sepay');

        const mockAdminService = {
            getSePayEvents: async () => ({
                items: [{ id: 1, content: 'HD 99', transferAmount: 500000, errorReason: 'Không khớp' }],
                total: 1,
                page: 1,
                pageSize: 5
            })
        };

        const res = await sepayTool.run({ id: 1 }, { limit: 5 }, { adminService: mockAdminService });
        assert.equal(res.count, 1);
        assert.equal(res.events.length, 1);
        assert.equal(res.events[0].id, 1);
    });

    it('[P4-01] emailService.sendNewPasswordEmail phải escape HTML trong tên người nhận', () => {
        const emailSrc = fs.readFileSync(path.join(__dirname, '../src/services/emailService.js'), 'utf8');
        assert.match(emailSrc, /escapeHtml\(name\)/);
    });

    it('[P4-01] Controllers không trả thẳng err.message khi lỗi 500', () => {
        const controllers = [
            'authController.js',
            'notificationController.js',
            'sepayController.js',
            'contractController.js',
            'depositController.js',
            'tenantController.js',
        ];
        for (const file of controllers) {
            const src = fs.readFileSync(path.join(__dirname, '../src/controllers', file), 'utf8');
            assert.ok(src.includes('sendError'), `${file} phải dùng sendError(res, err)`);
        }
    });
});
