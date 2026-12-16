/**
 * TDD Unit Tests: Luồng nhắc chốt số điện nước qua Telegram -> Khách gửi ảnh AI OCR ->
 * Tự xuất hóa đơn & gửi QR -> Khách báo đã đóng (tiền mặt/CK) -> Chủ trọ duyệt trên Telegram.
 */
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');

const User = require('../src/models/User');
const Contract = require('../src/models/Contract');
const Room = require('../src/models/Room');
const Building = require('../src/models/Building');
const MeterReading = require('../src/models/MeterReading');
const Invoice = require('../src/models/Invoice');

const meterService = require('../src/services/meterService');
const aiService = require('../src/services/aiService');
const invoiceService = require('../src/services/invoiceService');
const telegramRouter = require('../src/routes/telegramRoutes');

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

const webhook = telegramRouter.stack.find(l => l.route?.path === '/webhook').route.stack[0].handle;
const callWebhook = async (body) => {
    setEnv('TELEGRAM_WEBHOOK_SECRET', undefined);
    setEnv('NODE_ENV', 'development');
    const res = {};
    res.status = (c) => { res.statusCode = c; return res; };
    res.send = (b) => { res.body = b; return res; };
    await webhook({ body, headers: {} }, res);
    return res;
};

describe('Giai đoạn 1: Chủ nhà gửi nhắc chốt số điện nước qua Telegram', () => {
    test('notifyTenantsMeterReading gửi tin nhắn kèm nút chụp điện/nước tới khách đã liên kết Telegram', async () => {
        const sent = [];
        stub(axios, 'post', async (url, payload) => {
            sent.push({ url, payload });
            return { data: { ok: true } };
        });

        stub(Contract, 'findAll', async () => [
            {
                id: 10,
                roomId: 5,
                tenantId: 7,
                room: { id: 5, roomNumber: '101', building: { id: 1, name: 'Nhà Trọ A', landlordId: 2 } },
                tenant: { id: 7, name: 'Nguyễn Văn A', telegramChatId: '777' }
            },
            {
                id: 11,
                roomId: 6,
                tenantId: 8,
                room: { id: 6, roomNumber: '102', building: { id: 1, name: 'Nhà Trọ A', landlordId: 2 } },
                tenant: { id: 8, name: 'Trần Thị B', telegramChatId: null }
            }
        ]);

        const result = await meterService.notifyTenantsMeterReading(2, { period: '2026-12' });
        assert.equal(result.sentCount, 1);
        assert.equal(result.skippedCount, 1);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].payload.chat_id, '777');
        assert.match(sent[0].payload.text, /12\/2026/);
        const buttons = sent[0].payload.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
        assert.deepEqual(buttons, [
            'tenant_meter_electricity_5_2026-12',
            'tenant_meter_water_5_2026-12'
        ]);
    });
});

describe('Giai đoạn 2 & 3: Khách gửi ảnh OCR -> Lưu chỉ số -> Tự xuất hóa đơn & gửi QR khi đủ 2 số', () => {
    test('Khách chọn gửi ảnh điện -> gửi ảnh -> AI OCR -> xác nhận lưu -> đủ điện+nước tự xuất hóa đơn & gửi QR', async () => {
        const calls = [];
        stub(axios, 'post', async (url, payload) => {
            calls.push({ url, payload });
            return { data: { ok: true } };
        });
        stub(axios, 'get', async (url) => {
            if (url.includes('/getFile')) {
                return { data: { ok: true, result: { file_path: 'photos/meter.jpg' } } };
            }
            return { data: Buffer.from('fake-jpeg-bytes') };
        });

        stub(User, 'findOne', async () => ({ id: 7, name: 'Khách A', roleData: { name: 'tenant' } }));
        stub(Contract, 'findOne', async () => ({
            id: 10,
            roomId: 5,
            tenantId: 7,
            status: 'active',
            room: { id: 5, roomNumber: '101', building: { id: 1, name: 'Nhà Trọ A', landlordId: 2 } }
        }));

        let ocrCalled = false;
        stub(aiService, 'readMeterFromImage', async (input) => {
            ocrCalled = true;
            // Phải truyền Buffer hợp lệ và nhận đúng shape thực tế { readingValue } của aiService
            assert.equal(Buffer.isBuffer(input), true);
            return { message: 'AI đã trích xuất chỉ số thành công', readingValue: 1250, raw: '1250' };
        });

        // Bước 2a: Bấm nút gửi ảnh điện
        await callWebhook({
            callback_query: { message: { chat: { id: 777 } }, data: 'tenant_meter_electricity_5_2026-12' }
        });
        assert.match(calls.at(-1).payload.text, /ảnh đồng hồ điện/i);

        // Bước 2b: Gửi ảnh lên Telegram
        await callWebhook({
            message: {
                chat: { id: 777 },
                photo: [{ file_id: 'small' }, { file_id: 'large_file_id' }]
            }
        });
        assert.equal(ocrCalled, true);
        assert.match(calls.at(-1).payload.text, /1250/);
        const ocrButtons = calls.at(-1).payload.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
        assert.deepEqual(ocrButtons, [
            'tenant_meter_confirm_5_electricity_2026-12_1250',
            'tenant_meter_manual_5_electricity_2026-12'
        ]);

        // Bước 3: Xác nhận lưu -> đủ cả điện & nước -> tự xuất hóa đơn & gửi QR
        let savedPayload = null;
        stub(meterService, 'updateRoomReadings', async (landlordId, payload) => {
            savedPayload = { landlordId, payload };
            return { updated: true };
        });
        stub(MeterReading, 'findAll', async () => [
            { type: 'electricity', readingValue: 1250 },
            { type: 'water', readingValue: 45 }
        ]);
        stub(Invoice, 'findOne', async () => null);
        let generatedArgs = null;
        stub(invoiceService, 'generateInvoice', async (arg1, landlordId) => {
            generatedArgs = { arg1, landlordId };
            // Shape trả về thực tế của invoiceService.generateInvoice
            return {
                message: 'Xuất hóa đơn tháng 12/2026 thành công',
                invoice: {
                    id: 42,
                    roomNumber: '101',
                    qrCode: 'https://qr.sepay.vn/img?bank=VCB&acc=1020304050&amount=3850000',
                    total: 3850000
                }
            };
        });
        stub(Invoice, 'findByPk', async (id) => ({
            id,
            month: 12,
            year: 2026,
            totalAmount: 3850000,
            roomPrice: 3000000,
            electricityTotal: 700000,
            waterTotal: 150000,
            serviceTotal: 0,
            qrCodeUrl: 'https://qr.sepay.vn/img?bank=VCB&acc=1020304050&amount=3850000'
        }));

        await callWebhook({
            callback_query: { message: { chat: { id: 777 } }, data: 'tenant_meter_confirm_5_electricity_2026-12_1250' }
        });

        assert.deepEqual(savedPayload, {
            landlordId: 2,
            payload: { roomId: 5, electricityValue: 1250, period: '2026-12' }
        });
        assert.deepEqual(generatedArgs, {
            arg1: { contractId: 10, roomId: 5, month: 12, year: 2026 },
            landlordId: 2
        });

        const qrCall = calls.find(c => c.url.includes('/sendPhoto'));
        assert.ok(qrCall, 'Phải gửi ảnh QR hóa đơn cho khách thuê');
        assert.equal(qrCall.payload.photo, 'https://qr.sepay.vn/img?bank=VCB&acc=1020304050&amount=3850000');
        assert.match(qrCall.payload.caption, /3\.850\.000 VNĐ/);
        assert.match(qrCall.payload.caption, /Tiền phòng: 3\.000\.000 VNĐ/);
        assert.match(qrCall.payload.caption, /Tiền điện: 700\.000 VNĐ/);
        assert.match(qrCall.payload.caption, /Tiền nước: 150\.000 VNĐ/);
        const payButtons = qrCall.payload.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
        assert.deepEqual(payButtons, ['tenant_paid_bank_42', 'tenant_paid_cash_42']);
    });

    test('Gửi xong điện (thiếu nước) tự động chuyển phiên sang chờ ảnh nước mà không cần bấm nút lại', async () => {
        const calls = [];
        stub(axios, 'post', async (url, payload) => {
            calls.push({ url, payload });
            return { data: { ok: true } };
        });
        stub(axios, 'get', async (url) => {
            if (url.includes('/getFile')) {
                return { data: { ok: true, result: { file_path: 'photos/water.jpg' } } };
            }
            return { data: Buffer.from('fake-water-jpeg') };
        });
        stub(User, 'findOne', async () => ({ id: 7, name: 'Khách A', roleData: { name: 'tenant' } }));
        stub(Contract, 'findOne', async () => ({
            id: 10,
            roomId: 5,
            tenantId: 7,
            status: 'active',
            room: { id: 5, roomNumber: '101', building: { id: 1, name: 'Nhà Trọ A', landlordId: 2 } }
        }));
        stub(meterService, 'updateRoomReadings', async () => ({ updated: true }));
        stub(MeterReading, 'findAll', async () => [{ type: 'electricity', readingValue: 1250 }]);
        stub(aiService, 'readMeterFromImage', async () => ({ readingValue: 45, raw: '45' }));

        // 1. Xác nhận lưu điện -> thiếu nước -> tự động mở session WAITING_METER_PHOTO cho nước
        await callWebhook({
            callback_query: { message: { chat: { id: 777 } }, data: 'tenant_meter_confirm_5_electricity_2026-12_1250' }
        });
        assert.match(calls.at(-1).payload.text, /thiếu chỉ số \*\*nước\*\*/i);

        // 2. Khách gửi thẳng ảnh đồng hồ nước mà không bấm nút lại
        await callWebhook({
            message: {
                chat: { id: 777 },
                photo: [{ file_id: 'water_file_id' }]
            }
        });
        const ocrBtns = calls.at(-1).payload.reply_markup?.inline_keyboard?.flat()?.map(b => b.callback_data) || [];
        assert.deepEqual(ocrBtns, [
            'tenant_meter_confirm_5_water_2026-12_45',
            'tenant_meter_manual_5_water_2026-12'
        ]);
    });

    test('Nhập tay số nhỏ hơn kỳ trước báo lỗi nhưng vẫn giữ phiên để nhập lại ngay tin nhắn sau', async () => {
        const calls = [];
        stub(axios, 'post', async (url, payload) => {
            calls.push({ url, payload });
            return { data: { ok: true } };
        });
        stub(User, 'findOne', async () => ({ id: 7, name: 'Khách A', roleData: { name: 'tenant' } }));
        stub(Contract, 'findOne', async () => ({
            id: 10,
            roomId: 5,
            tenantId: 7,
            status: 'active',
            room: { id: 5, roomNumber: '101', building: { id: 1, name: 'Nhà Trọ A', landlordId: 2 } }
        }));
        let savedValue = null;
        stub(meterService, 'updateRoomReadings', async (_landlordId, payload) => {
            if (payload.electricityValue < 1000) {
                const err = new Error('Chỉ số điện mới (100) nhỏ hơn chỉ số kỳ trước (1000)');
                err.statusCode = 400;
                throw err;
            }
            savedValue = payload.electricityValue;
            return { updated: true };
        });
        stub(MeterReading, 'findAll', async () => [{ type: 'electricity', readingValue: 1250 }]);

        // 1. Chọn nhập tay
        await callWebhook({
            callback_query: { message: { chat: { id: 777 } }, data: 'tenant_meter_manual_5_electricity_2026-12' }
        });
        // 2. Nhập số nhỏ hơn -> báo lỗi
        await callWebhook({ message: { chat: { id: 777 }, text: '100' } });
        assert.match(calls.at(-1).payload.text, /nhỏ hơn chỉ số kỳ trước/);

        // 3. Nhập lại số hợp lệ ngay ở tin nhắn tiếp theo -> lưu thành công không cần bấm nút lại
        await callWebhook({ message: { chat: { id: 777 }, text: '1250' } });
        assert.equal(savedValue, 1250);
        assert.match(calls.find(c => /Đã cập nhật chỉ số điện/.test(c.payload.text))?.payload?.text || '', /1250 kWh/);
    });
});

describe('Giai đoạn 4: Khách báo đóng tiền -> Chủ trọ kiểm tra & chuyển trạng thái trên Telegram', () => {
    test('Associations: Invoice phải có quan hệ belongsTo(Contract, as: "contract") để include không lỗi EagerLoadingError', () => {
        require('../src/models/associations')();
        assert.ok(Invoice.associations?.contract, 'Invoice.associations.contract phải được định nghĩa');
        assert.ok(Invoice.associations?.roomDetails, 'Invoice.associations.roomDetails phải được định nghĩa');
        assert.ok(Contract.associations?.tenant, 'Contract.associations.tenant phải được định nghĩa');
    });

    test('Khách chọn tiền mặt -> gửi thông báo cho chủ trọ -> chủ trọ xác nhận đã nhận tiền', async () => {
        const calls = [];
        stub(axios, 'post', async (url, payload) => {
            calls.push({ url, payload });
            return { data: { ok: true } };
        });

        const invoiceMock = {
            id: 42,
            month: 12,
            year: 2026,
            totalAmount: 3850000,
            isPaid: false,
            contract: {
                id: 10,
                tenantId: 7,
                tenant: { id: 7, name: 'Khách A', telegramChatId: '777' }
            },
            roomDetails: {
                id: 5,
                roomNumber: '101',
                building: { id: 1, landlordId: 2, landlord: { id: 2, name: 'Chủ A', telegramChatId: '222' } }
            }
        };
        stub(Invoice, 'findByPk', async () => invoiceMock);

        // 1. Khách bấm Đóng tiền mặt
        stub(User, 'findOne', async () => ({ id: 7, name: 'Khách A', roleData: { name: 'tenant' } }));
        await callWebhook({
            callback_query: { message: { chat: { id: 777 } }, data: 'tenant_paid_cash_42' }
        });

        const landlordNotify = calls.find(c => c.payload.chat_id === '222');
        assert.ok(landlordNotify, 'Phải gửi thông báo cho chủ trọ');
        assert.match(landlordNotify.payload.text, /Tiền mặt/i);
        assert.match(landlordNotify.payload.text, /101/);
        const landlordBtns = landlordNotify.payload.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
        assert.deepEqual(landlordBtns, ['landlord_invoice_confirm_42_cash', 'landlord_invoice_reject_42']);

        // 2. Chủ trọ bấm Xác nhận đã nhận tiền
        let paymentArgs = null;
        stub(User, 'findOne', async () => ({ id: 2, name: 'Chủ A', roleData: { name: 'landlord' } }));
        stub(invoiceService, 'updatePaymentStatus', async (...a) => {
            paymentArgs = a;
            return { id: 42, isPaid: true };
        });

        await callWebhook({
            callback_query: { message: { chat: { id: 222 } }, data: 'landlord_invoice_confirm_42_cash' }
        });

        assert.deepEqual(paymentArgs, [42, { isPaid: true, paymentMethod: 'cash' }, 2]);
        assert.ok(calls.some(c => c.payload.chat_id === 222 && /Đã xác nhận/.test(c.payload.text)));
        assert.ok(calls.some(c => c.payload.chat_id === '777' && /đã được chủ trọ xác nhận/i.test(c.payload.text)));
    });
});
