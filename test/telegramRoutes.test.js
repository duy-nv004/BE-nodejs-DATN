/**
 * Unit test webhook Telegram (src/routes/telegramRoutes.js) — stub model + axios, không cần DB.
 * Chạy: node --test test/telegramRoutes.test.js
 */
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const User = require('../src/models/User');
const Contract = require('../src/models/Contract');
const Room = require('../src/models/Room');
const Building = require('../src/models/Building');
const SupportRequest = require('../src/models/SupportRequest');
const PlanUpgradeRequest = require('../src/models/PlanUpgradeRequest');
const SePayEvent = require('../src/models/SePayEvent');
const LandlordTicket = require('../src/models/LandlordTicket');
const supportService = require('../src/services/supportService');
const router = require('../src/routes/telegramRoutes');

const restores = [];
const stub = (obj, key, fn) => {
    const orig = obj[key];
    obj[key] = fn;
    restores.push(() => { obj[key] = orig; });
};
const setEnv = (key, value) => {
    const orig = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    restores.push(() => { if (orig === undefined) delete process.env[key]; else process.env[key] = orig; });
};
afterEach(() => { while (restores.length) restores.pop()(); });

const webhook = router.stack.find(l => l.route?.path === '/webhook').route.stack[0].handle;
const call = async (body, headers = {}) => {
    const res = {};
    res.status = (c) => { res.statusCode = c; return res; };
    res.send = (b) => { res.body = b; return res; };
    await webhook({ body, headers }, res);
    return res;
};
const devEnv = () => {
    setEnv('TELEGRAM_WEBHOOK_SECRET', undefined);
    setEnv('NODE_ENV', 'development');
};
const captureMessages = () => {
    const sent = [];
    stub(axios, 'post', async (url, payload) => { sent.push(payload); return {}; });
    return sent;
};

describe('xác thực webhook (F3)', () => {
    test('production thiếu TELEGRAM_WEBHOOK_SECRET thì 401', async () => {
        setEnv('TELEGRAM_WEBHOOK_SECRET', undefined);
        setEnv('NODE_ENV', 'production');
        let touched = false;
        stub(User, 'findOne', async () => { touched = true; return null; });
        captureMessages();
        const res = await call({ message: { chat: { id: 1 }, text: '/menu' } });
        assert.equal(res.statusCode, 401);
        assert.equal(touched, false);
    });

    test('dev thiếu secret vẫn xử lý', async () => {
        devEnv();
        captureMessages();
        stub(User, 'findOne', async () => null);
        const res = await call({ message: { chat: { id: 1 }, text: '/menu' } });
        assert.equal(res.statusCode, 200);
    });

    test('sai secret thì 401', async () => {
        setEnv('TELEGRAM_WEBHOOK_SECRET', 's3cret');
        const res = await call({}, { 'x-telegram-bot-api-secret-token': 'nope' });
        assert.equal(res.statusCode, 401);
    });
});

describe('báo hỏng qua Telegram đi qua supportService (F1)', () => {
    const tenantSetup = () => {
        devEnv();
        const sent = captureMessages();
        stub(User, 'findOne', async () => ({ id: 7, roleData: { name: 'tenant' } }));
        stub(Contract, 'findAll', async () => [{ id: 11, roomId: 5, room: { roomNumber: '101' } }]);
        stub(Room, 'findByPk', async () => null);
        return sent;
    };

    test('tạo yêu cầu bằng createTenantRequest kèm mức độ và ảnh sự cố', async () => {
        const sent = tenantSetup();
        let directCreate = false;
        stub(SupportRequest, 'create', async () => { directCreate = true; return { id: 1 }; });
        let args;
        stub(supportService, 'createTenantRequest', async (...a) => { args = a; return { supportRequest: { id: 42 } }; });
        stub(axios, 'get', async (url) => {
            if (url.includes('/getFile')) return { data: { ok: true, result: { file_path: 'photos/issue.jpg' } } };
            return { data: Buffer.from('fake-issue-jpeg') };
        });

        // 1. Bấm Báo hỏng -> nhập mô tả -> hỏi mức độ
        await call({ callback_query: { message: { chat: { id: 900 } }, data: 'tenant_report_issue' } });
        await call({ message: { chat: { id: 900 }, text: 'Bóng đèn cháy' } });
        const sevButtons = sent.at(-1).reply_markup?.inline_keyboard?.flat()?.map(b => b.callback_data) || [];
        assert.deepEqual(sevButtons, [
            'tenant_issue_severity_low',
            'tenant_issue_severity_medium',
            'tenant_issue_severity_high',
            'cancel_action'
        ]);

        // 2. Chọn mức độ Cao -> hỏi gửi ảnh (hoặc gửi ngay)
        await call({ callback_query: { message: { chat: { id: 900 } }, data: 'tenant_issue_severity_high' } });
        const photoPromptBtns = sent.at(-1).reply_markup?.inline_keyboard?.flat()?.map(b => b.callback_data) || [];
        assert.ok(photoPromptBtns.includes('tenant_issue_submit'));

        // 3. Gửi 1 ảnh sự cố rồi bấm Gửi báo cáo
        await call({ message: { chat: { id: 900 }, photo: [{ file_id: 'issue_photo_1' }] } });
        assert.match(sent.at(-1).text, /1\/3 ảnh/);

        await call({ callback_query: { message: { chat: { id: 900 } }, data: 'tenant_issue_submit' } });

        assert.equal(directCreate, false);
        assert.equal(args[0], 7);
        assert.equal(args[1].description, 'Bóng đèn cháy');
        assert.equal(args[1].roomId, 5);
        assert.equal(args[1].severity, 'high');
        assert.equal(Array.isArray(args[1].images), true);
        assert.equal(args[1].images.length, 1);
        assert.match(sent.at(-1).text, /Đã gửi báo hỏng thành công/);
    });

    test('service lỗi thì báo lỗi cho khách, không báo thành công', async () => {
        const sent = tenantSetup();
        stub(supportService, 'createTenantRequest', async () => {
            const e = new Error('Bạn phải ở trong phòng có hợp đồng kích hoạt mới có thể báo sự cố.');
            e.statusCode = 400;
            throw e;
        });

        await call({ callback_query: { message: { chat: { id: 901 } }, data: 'tenant_report_issue' } });
        await call({ message: { chat: { id: 901 }, text: 'Hỏng vòi' } });
        await call({ callback_query: { message: { chat: { id: 901 } }, data: 'tenant_issue_severity_medium' } });
        await call({ callback_query: { message: { chat: { id: 901 } }, data: 'tenant_issue_submit' } });

        assert.match(sent.at(-1).text, /hợp đồng kích hoạt/);
        assert.ok(!sent.some(m => /báo hỏng thành công/.test(m.text)));
    });
});

describe('chủ nhà đổi trạng thái qua Telegram đi qua supportService (F1)', () => {
    const setup = (status = 'pending') => {
        devEnv();
        const sent = captureMessages();
        stub(User, 'findOne', async () => ({ id: 2, roleData: { name: 'landlord' } }));
        const request = {
            id: 3, status, description: 'Vòi rò',
            tenant: { telegramChatId: '777' },
            room: { roomNumber: '101', building: { landlordId: 2 } },
            update: async () => { throw new Error('không được gọi update trực tiếp'); }
        };
        stub(SupportRequest, 'findByPk', async () => request);
        return sent;
    };
    const press = (data) => call({ callback_query: { message: { chat: { id: 500 } }, data } });

    test('gọi updateRequestStatus với landlordId, requestId và trạng thái DB', async () => {
        const sent = setup();
        let args;
        stub(supportService, 'updateRequestStatus', async (...a) => { args = a; return {}; });
        await press('landlord_status_repairing_3');
        assert.deepEqual(args, [2, '3', { status: 'in_progress' }]);
        assert.match(sent[0].text, /Đang sửa/);
        assert.equal(sent[1].chat_id, '777');
    });

    test('chuyển không hợp lệ thì báo lỗi, không nhắn khách', async () => {
        const sent = setup('resolved');
        stub(supportService, 'updateRequestStatus', async () => {
            const e = new Error('Không thể chuyển trạng thái sự cố.');
            e.statusCode = 400;
            throw e;
        });
        await press('landlord_status_repairing_3');
        assert.equal(sent.length, 1);
        assert.match(sent[0].text, /Không thể chuyển/);
    });

    test('cùng trạng thái thì không gọi service, không nhắn khách', async () => {
        const sent = setup('resolved');
        let called = false;
        stub(supportService, 'updateRequestStatus', async () => { called = true; return {}; });
        await press('landlord_status_resolved_3');
        assert.equal(called, false);
        assert.equal(sent.length, 1);
    });
});

describe('T2.13 & T2.17: /start gỡ chatId trùng và escape Markdown', () => {
    test('/start <token> gỡ telegramChatId khỏi tài khoản cũ trước khi lưu tài khoản mới', async () => {
        devEnv();
        const sent = captureMessages();
        const order = [];
        let clearArgs;
        stub(User, 'update', async (values, opts) => {
            order.push('update');
            clearArgs = [values, opts];
            return [1];
        });
        const linkedUser = {
            id: 9,
            telegramChatId: null,
            telegramLinkToken: 'tok123',
            telegramLinkTokenExpiresAt: new Date(Date.now() + 60000),
            roleData: { name: 'tenant' },
            save: async () => { order.push('save'); }
        };
        stub(User, 'findOne', async () => linkedUser);

        const res = await call({ message: { chat: { id: 888 }, text: '/start tok123' } });
        assert.equal(res.statusCode, 200);
        assert.deepEqual(order, ['update', 'save']);
        assert.deepEqual(clearArgs[0], { telegramChatId: null });
        assert.equal(clearArgs[1].where.telegramChatId, '888');
        assert.equal(linkedUser.telegramChatId, '888');
        assert.match(sent[0].text, /Kết nối thành công/);
    });

    test('escape Markdown cho dữ liệu động khi hiển thị hợp đồng / báo hỏng', async () => {
        devEnv();
        const sent = captureMessages();
        stub(User, 'findOne', async () => ({ id: 7, roleData: { name: 'tenant' } }));
        stub(Contract, 'findAll', async () => [{
            id: 11,
            roomId: 5,
            startDate: '2026-01-01',
            endDate: '2026-12-31',
            deposit: 1000000,
            electricityPrice: 3500,
            waterPrice: 20000,
            room: { roomNumber: '101_A', price: 3000000, building: { name: 'Tòa *Sao* [1]' } }
        }]);

        await call({ callback_query: { message: { chat: { id: 900 } }, data: 'tenant_contract' } });
        assert.ok(sent[0].text.includes('101\\_A'));
        assert.ok(sent[0].text.includes('Tòa \\*Sao\\* \\[1\\]'));
    });
});

describe('Mục lục lệnh, menu nút bấm và lệnh slash theo từng vai trò', () => {
    const captureAllRequests = () => {
        const calls = [];
        stub(axios, 'post', async (url, payload) => {
            calls.push({ url, payload });
            return {};
        });
        return calls;
    };

    const mockLinkedUser = (roleName, extra = {}) => ({
        id: 15,
        name: 'Nguyen Van Duy',
        telegramChatId: '7001',
        telegramLinkToken: 'tok_role',
        telegramLinkTokenExpiresAt: new Date(Date.now() + 60000),
        roleData: { name: roleName },
        save: async () => {},
        ...extra
    });

    test('/start <token> cho chủ nhà gửi mục lục lệnh + đủ nút menu + gọi setMyCommands theo chat', async () => {
        devEnv();
        const calls = captureAllRequests();
        stub(User, 'update', async () => [0]);
        stub(User, 'findOne', async () => mockLinkedUser('landlord'));

        const res = await call({ message: { chat: { id: 7001 }, text: '/start tok_role' } });
        assert.equal(res.statusCode, 200);

        const msgCall = calls.find(c => c.url.includes('/sendMessage'));
        assert.ok(msgCall, 'Phải gửi tin nhắn chào');
        assert.match(msgCall.payload.text, /\/doanhthu/);
        assert.match(msgCall.payload.text, /\/phongtrong/);
        assert.match(msgCall.payload.text, /\/suco/);
        assert.match(msgCall.payload.text, /\/help/);

        const buttons = msgCall.payload.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
        assert.deepEqual(buttons, ['landlord_revenue', 'landlord_rooms', 'landlord_pending_issues', 'landlord_notify_meter', 'show_help']);

        const cmdCall = calls.find(c => c.url.includes('/setMyCommands'));
        assert.ok(cmdCall, 'Phải gọi setMyCommands cho chat_id vừa liên kết');
        assert.deepEqual(cmdCall.payload.scope, { type: 'chat', chat_id: '7001' });
        assert.ok(cmdCall.payload.commands.some(c => c.command === 'doanhthu'));
    });

    test('/start <token> cho khách thuê gửi mục lục lệnh + đủ nút menu + setMyCommands', async () => {
        devEnv();
        const calls = captureAllRequests();
        stub(User, 'update', async () => [0]);
        stub(User, 'findOne', async () => mockLinkedUser('tenant'));

        await call({ message: { chat: { id: 7002 }, text: '/start tok_role' } });

        const msgCall = calls.find(c => c.url.includes('/sendMessage'));
        assert.match(msgCall.payload.text, /\/hoadon/);
        assert.match(msgCall.payload.text, /\/hopdong/);
        assert.match(msgCall.payload.text, /\/baohong/);
        assert.match(msgCall.payload.text, /\/chunha/);

        const buttons = msgCall.payload.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
        assert.deepEqual(buttons, ['tenant_invoice', 'tenant_contract', 'tenant_report_issue', 'tenant_landlord', 'show_help']);

        const cmdCall = calls.find(c => c.url.includes('/setMyCommands'));
        assert.ok(cmdCall);
        assert.ok(cmdCall.payload.commands.some(c => c.command === 'hoadon'));
    });

    test('/start <token> cho admin gửi mục lục lệnh + menu admin + setMyCommands', async () => {
        devEnv();
        const calls = captureAllRequests();
        stub(User, 'update', async () => [0]);
        stub(User, 'findOne', async () => mockLinkedUser('admin'));

        await call({ message: { chat: { id: 7003 }, text: '/start tok_role' } });

        const msgCall = calls.find(c => c.url.includes('/sendMessage'));
        assert.match(msgCall.payload.text, /Quản trị viên/);
        assert.match(msgCall.payload.text, /\/thongke/);
        assert.match(msgCall.payload.text, /\/nangcap/);
        assert.match(msgCall.payload.text, /\/sepay/);
        assert.match(msgCall.payload.text, /\/khieunai/);

        const buttons = msgCall.payload.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
        assert.deepEqual(buttons, ['admin_stats', 'admin_upgrades', 'admin_sepay', 'admin_tickets', 'show_help']);

        const cmdCall = calls.find(c => c.url.includes('/setMyCommands'));
        assert.ok(cmdCall);
        assert.ok(cmdCall.payload.commands.some(c => c.command === 'thongke'));
    });

    test('/help trả về mục lục lệnh đúng vai trò và menu nút bấm', async () => {
        devEnv();
        const sent = captureMessages();
        stub(User, 'findOne', async () => mockLinkedUser('landlord'));

        await call({ message: { chat: { id: 7001 }, text: '/help' } });
        assert.match(sent[0].text, /MỤC LỤC LỆNH/);
        assert.match(sent[0].text, /\/doanhthu/);
        assert.ok(sent[0].reply_markup?.inline_keyboard?.length > 0);
    });

    test('lệnh slash /phongtrong hoạt động cho chủ nhà và /thongke bị chặn nếu là khách thuê', async () => {
        devEnv();
        const sent = captureMessages();
        stub(User, 'findOne', async () => mockLinkedUser('landlord'));
        stub(Room, 'findAll', async () => [{ status: 'empty' }, { status: 'occupied' }]);

        await call({ message: { chat: { id: 7001 }, text: '/phongtrong' } });
        assert.match(sent[0].text, /THỐNG KÊ PHÒNG TRỐNG/);
        assert.match(sent[0].text, /Đang trống:\*\* 1 phòng/);

        // Đổi sang khách thuê gọi lệnh admin
        stub(User, 'findOne', async () => mockLinkedUser('tenant'));
        await call({ message: { chat: { id: 7002 }, text: '/thongke' } });
        assert.match(sent[1].text, /không có quyền/i);
    });

    test('admin dùng /thongke, /nangcap, /sepay, /khieunai trả về dữ liệu tổng hợp', async () => {
        devEnv();
        const sent = captureMessages();
        stub(User, 'findOne', async () => mockLinkedUser('admin'));
        stub(User, 'count', async () => 5);
        stub(Building, 'count', async () => 8);
        stub(Room, 'count', async () => 40);
        stub(PlanUpgradeRequest, 'count', async () => 2);
        stub(PlanUpgradeRequest, 'findAll', async () => [{ id: 1, planName: 'pro', amount: 299000, transferCode: 'PLAN 1 PRO' }]);
        stub(SePayEvent, 'findAll', async () => [{ id: 10, resultType: 'INVOICE', status: 'PROCESSED', transferAmount: 3500000 }]);
        stub(LandlordTicket, 'findAll', async () => [{ id: 3, title: 'Mở khóa tài khoản', email: 'a@b.com' }]);

        await call({ message: { chat: { id: 7003 }, text: '/thongke' } });
        await call({ message: { chat: { id: 7003 }, text: '/nangcap' } });
        await call({ message: { chat: { id: 7003 }, text: '/sepay' } });
        await call({ message: { chat: { id: 7003 }, text: '/khieunai' } });

        assert.match(sent[0].text, /THỐNG KÊ HỆ THỐNG/);
        assert.match(sent[1].text, /YÊU CẦU NÂNG CẤP GÓI/);
        assert.match(sent[2].text, /NHẬT KÝ SEPAY/);
        assert.match(sent[3].text, /TICKET KHÁNG NGHỊ/);
    });
});
