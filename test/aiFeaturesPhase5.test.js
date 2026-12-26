/**
 * TDD Test Suite cho 4 tính năng AI nâng cao:
 * 1. Chat SSE Streaming (chatService.chatStream + chatController.chatStream)
 * 2. Voice-to-Text Whisper (aiService.transcribeAudio)
 * 3. Natural Language Room Search (aiService.parseNaturalRoomSearch + publicController.aiSearchPublicRooms)
 * 4. AI Room Description Generator (aiService.generateRoomDescription)
 */
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const chatService = require('../src/services/chatService');
const chatController = require('../src/controllers/chatController');
const aiService = require('../src/services/aiService');
const publicController = require('../src/controllers/publicController');
const bookingService = require('../src/services/bookingService');

const landlordUser = { id: 3, name: 'Chủ Nhà B', plan: 'pro', roleData: { name: 'landlord' } };
const landlordSnap = {
    buildings: [{ id: 1, name: 'Sunshine House' }],
    rooms: { total: 5, empty: 2, occupied: 3, list: [{ id: 10, roomNumber: '102', status: 'empty', buildingId: 1 }] },
    unpaidInvoices: { count: 1, total: 3000000 },
    pendingContracts: 0,
    openRequests: 0
};
const fakeRepo = {
    landlordSnapshot: async () => landlordSnap
};

const origChatStream = chatService.chatStream;
const origGetPublicRooms = bookingService.getPublicRooms;
const origGetPublicLocations = bookingService.getPublicLocations;
const origParseSearch = aiService.parseNaturalRoomSearch;

afterEach(() => {
    chatService.chatStream = origChatStream;
    bookingService.getPublicRooms = origGetPublicRooms;
    bookingService.getPublicLocations = origGetPublicLocations;
    aiService.parseNaturalRoomSearch = origParseSearch;
});

describe('1. Chat SSE Streaming (chatService.chatStream & chatController.chatStream)', () => {
    test('chatService.chatStream phát từng token qua onToken và trả về reply cuối', async () => {
        const tokens = [];
        const mockAi = {
            async completeStream(messages, tools, { onToken }) {
                onToken('Doanh thu ');
                onToken('tháng này là 10 triệu.');
                return 'Doanh thu tháng này là 10 triệu.';
            }
        };

        const result = await chatService.chatStream(
            landlordUser,
            [{ role: 'user', content: 'Doanh thu?' }],
            { onToken: (t) => tokens.push(t), repo: fakeRepo, ai: mockAi, toolsForUser: () => [] }
        );

        assert.deepEqual(tokens, ['Doanh thu ', 'tháng này là 10 triệu.']);
        assert.equal(result.reply, 'Doanh thu tháng này là 10 triệu.');
    });

    test('chatService.chatStream trả pendingAction khi AI đề xuất 1 tool_call', async () => {
        const mockAi = {
            async completeStream() {
                return {
                    toolCall: { name: 'update_meter_readings', arguments: { roomId: 10, electricityValue: 1450, waterValue: 82 } },
                    content: 'Xác nhận ghi điện 1450, nước 82 cho phòng 102?'
                };
            }
        };

        const result = await chatService.chatStream(
            landlordUser,
            [{ role: 'user', content: 'Ghi điện phòng 102 là 1450, nước 82' }],
            { onToken: () => {}, repo: fakeRepo, ai: mockAi, toolsForUser: () => [] }
        );

        assert.equal(result.pendingAction.tool, 'update_meter_readings');
        assert.equal(result.pendingAction.params.electricityValue, 1450);
        assert.ok(result.pendingAction.actionId);
    });

    test('chatController.chatStream thiết lập SSE header và phát event token + done', async () => {
        chatService.chatStream = async (user, messages, { onToken }) => {
            onToken('Xin ');
            onToken('chào');
            return { reply: 'Xin chào', pendingAction: null };
        };

        const req = new EventEmitter();
        req.user = landlordUser;
        req.body = { messages: [{ role: 'user', content: 'Chào' }] };

        const chunks = [];
        let headers = null;
        let status = null;
        const res = {
            writeHead: (s, h) => { status = s; headers = h; },
            flushHeaders: () => {},
            write: (chunk) => chunks.push(chunk),
            end: () => {},
            status: (s) => { status = s; return res; },
            json: (b) => chunks.push(JSON.stringify(b))
        };

        await chatController.chatStream(req, res);
        assert.equal(status, 200);
        assert.equal(headers['Content-Type'], 'text/event-stream');
        const joined = chunks.join('');
        assert.match(joined, /event: token/);
        assert.match(joined, /event: done/);
        assert.match(joined, /Xin chào/);
    });
});

describe('2. Voice-to-Text Whisper (aiService.transcribeAudio)', () => {
    test('từ chối 400 nếu thiếu file hoặc buffer rỗng', async () => {
        await assert.rejects(
            () => aiService.transcribeAudio(null),
            (e) => e.statusCode === 400
        );
        await assert.rejects(
            () => aiService.transcribeAudio({ buffer: Buffer.alloc(0) }),
            (e) => e.statusCode === 400
        );
    });

    test('gọi Whisper model whisper-1 với language="vi" và trả về { text }', async () => {
        let captured = null;
        aiService.__setOpenAIClientForTest({
            audio: {
                transcriptions: {
                    create: async (payload) => {
                        captured = payload;
                        return { text: 'Ghi điện phòng 102 là 1450, nước 82' };
                    }
                }
            }
        });

        const res = await aiService.transcribeAudio({
            buffer: Buffer.from('fake-webm-audio'),
            originalname: 'voice.webm',
            mimetype: 'audio/webm'
        });

        assert.equal(captured.model, 'whisper-1');
        assert.equal(captured.language, 'vi');
        assert.equal(res.text, 'Ghi điện phòng 102 là 1450, nước 82');
    });

    test('map lỗi OpenAI 429 sang 503', async () => {
        aiService.__setOpenAIClientForTest({
            audio: {
                transcriptions: {
                    create: async () => {
                        const err = new Error('Rate limit');
                        err.status = 429;
                        throw err;
                    }
                }
            }
        });

        await assert.rejects(
            () => aiService.transcribeAudio({ buffer: Buffer.from('abc'), originalname: 'a.webm', mimetype: 'audio/webm' }),
            (e) => e.statusCode === 503
        );
    });
});

describe('3. Natural Language Room Search (parseNaturalRoomSearch & aiSearchPublicRooms)', () => {
    test('parseNaturalRoomSearch từ chối query rỗng hoặc quá 300 ký tự', async () => {
        await assert.rejects(() => aiService.parseNaturalRoomSearch('   '), (e) => e.statusCode === 400);
        await assert.rejects(() => aiService.parseNaturalRoomSearch('a'.repeat(301)), (e) => e.statusCode === 400);
    });

    test('parseNaturalRoomSearch chuẩn hóa JSON filter và fallback sort hợp lệ', async () => {
        aiService.__setOpenAIClientForTest({
            chat: {
                completions: {
                    create: async () => ({
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    city: 'Hà Nội',
                                    district: 'Quận Cầu Giấy',
                                    maxPrice: '3500000',
                                    capacity: '2',
                                    amenities: ['Điều hòa', '', null],
                                    sort: 'invalid_sort',
                                    explanation: 'Đang tìm phòng ở Cầu Giấy giá dưới 3.5 triệu cho 2 người.'
                                })
                            }
                        }]
                    })
                }
            }
        });

        const parsed = await aiService.parseNaturalRoomSearch('Tìm phòng dưới 3.5 triệu gần Cầu Giấy, 2 người, có điều hòa');
        assert.equal(parsed.city, 'Hà Nội');
        assert.equal(parsed.district, 'Quận Cầu Giấy');
        assert.equal(parsed.maxPrice, 3500000);
        assert.equal(parsed.capacity, 2);
        assert.deepEqual(parsed.amenities, ['Điều hòa']);
        assert.equal(parsed.sort, 'newest');
        assert.ok(parsed.explanation.includes('Cầu Giấy'));
    });

    test('publicController.aiSearchPublicRooms fallback sang keyword search nếu AI lỗi', async () => {
        aiService.parseNaturalRoomSearch = async () => {
            const err = new Error('AI unavailable');
            err.statusCode = 503;
            throw err;
        };
        bookingService.getPublicLocations = async () => ({ cities: [] });
        let capturedQuery = null;
        bookingService.getPublicRooms = async (q) => {
            capturedQuery = q;
            return { data: [{ id: 1, roomNumber: '101' }], pagination: { page: 1, total: 1 } };
        };

        const res = {
            statusCode: 200,
            body: null,
            status(c) { this.statusCode = c; return this; },
            json(b) { this.body = b; return this; }
        };

        await publicController.aiSearchPublicRooms({ body: { query: 'Cầu Giấy điều hòa' } }, res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.fallback, true);
        assert.equal(capturedQuery.search, 'Cầu Giấy điều hòa');
        assert.equal(res.body.data.length, 1);
    });
});

describe('4. AI Room Description Generator (aiService.generateRoomDescription)', () => {
    test('từ chối 400 nếu thiếu thông số phòng cơ bản', async () => {
        await assert.rejects(() => aiService.generateRoomDescription(null), (e) => e.statusCode === 400);
        await assert.rejects(() => aiService.generateRoomDescription({}), (e) => e.statusCode === 400);
    });

    test('sinh title và description theo tone social / public_seo', async () => {
        aiService.__setOpenAIClientForTest({
            chat: {
                completions: {
                    create: async () => ({
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    title: 'Phòng trọ mới full đồ Cầu Giấy 25m2 - Giá chỉ 3.5tr',
                                    description: 'Phòng 102 diện tích 25m2, đầy đủ điều hòa, nóng lạnh, gần ĐH Quốc Gia.'
                                })
                            }
                        }]
                    })
                }
            }
        });

        const out = await aiService.generateRoomDescription({
            roomNumber: '102',
            price: 3500000,
            area: 25,
            capacity: 2,
            amenities: ['Điều hòa', 'Nóng lạnh'],
            buildingName: 'Sunshine House',
            district: 'Quận Cầu Giấy',
            city: 'Hà Nội',
            tone: 'social'
        });

        assert.ok(out.title.includes('Phòng trọ'));
        assert.ok(out.description.includes('25m2'));
    });
});
