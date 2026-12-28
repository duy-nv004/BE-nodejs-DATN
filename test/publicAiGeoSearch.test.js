const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { geocodeLandmark } = require('../src/utils/geocoding');
const aiService = require('../src/services/aiService');
const bookingService = require('../src/services/bookingService');
const geocoding = require('../src/utils/geocoding');
const publicController = require('../src/controllers/publicController');

const createMockRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => {
        res.statusCode = code;
        return res;
    };
    res.json = (data) => {
        res.body = data;
        return res;
    };
    return res;
};

describe('geocodeLandmark (TDD)', () => {
    it('trả về tọa độ từ Nominatim khi thành công', async () => {
        const mockFetch = async (url) => {
            assert.match(url, /nominatim\.openstreetmap\.org/);
            return {
                ok: true,
                json: async () => [{ lat: '21.0041', lon: '105.8431', display_name: 'Đại học Bách Khoa Hà Nội' }],
            };
        };
        const hit = await geocodeLandmark('Đại học Bách Khoa', 'Hà Nội', mockFetch);
        assert.deepEqual(hit, {
            lat: 21.0041,
            lng: 105.8431,
            displayName: 'Đại học Bách Khoa Hà Nội',
        });
    });

    it('fallback sang Photon khi Nominatim lỗi hoặc rỗng', async () => {
        let calls = 0;
        const mockFetch = async (url) => {
            calls += 1;
            if (url.includes('nominatim')) {
                return { ok: true, json: async () => [] };
            }
            assert.match(url, /photon\.komoot\.io/);
            return {
                ok: true,
                json: async () => ({
                    features: [
                        {
                            geometry: { coordinates: [105.841, 21.002] },
                            properties: { name: 'Bệnh viện Bạch Mai', city: 'Hà Nội' },
                        },
                    ],
                }),
            };
        };
        const hit = await geocodeLandmark('Bệnh viện Bạch Mai', 'Hà Nội', mockFetch);
        assert.equal(calls, 2);
        assert.equal(hit.lat, 21.002);
        assert.equal(hit.lng, 105.841);
    });

    it('trả null an toàn khi cả Nominatim và Photon đều lỗi', async () => {
        const mockFetch = async () => {
            throw new Error('Network down');
        };
        const hit = await geocodeLandmark('Trường XYZ', 'Hà Nội', mockFetch);
        assert.equal(hit, null);
    });
});

describe('aiSearchPublicRooms geo & landmark (TDD)', () => {
    let origGetLocations;
    let origParse;
    let origGetRooms;
    let origGeocode;

    beforeEach(() => {
        origGetLocations = bookingService.getPublicLocations;
        origParse = aiService.parseNaturalRoomSearch;
        origGetRooms = bookingService.getPublicRooms;
        origGeocode = geocoding.geocodeLandmark;
        bookingService.getPublicLocations = async () => ({ cities: ['Hà Nội'] });
    });

    afterEach(() => {
        bookingService.getPublicLocations = origGetLocations;
        aiService.parseNaturalRoomSearch = origParse;
        bookingService.getPublicRooms = origGetRooms;
        geocoding.geocodeLandmark = origGeocode;
    });

    it('lọc theo bán kính 5km quanh vị trí hiện tại khi nearMe=true và có lat/lng từ client', async () => {
        aiService.parseNaturalRoomSearch = async () => ({
            city: null,
            district: null,
            ward: null,
            minPrice: null,
            maxPrice: 3000000,
            minArea: null,
            maxArea: null,
            capacity: null,
            amenities: [],
            search: null,
            nearMe: true,
            radiusKm: 5,
            landmark: null,
            sort: 'newest',
            explanation: 'Tìm phòng dưới 3 triệu trong bán kính 5km.',
        });

        let capturedQuery = null;
        bookingService.getPublicRooms = async (q) => {
            capturedQuery = q;
            return { rooms: [], total: 0, page: 1, totalPages: 1 };
        };

        const req = {
            body: {
                query: 'tìm phòng giá nhỏ hơn 3 triệu và bán kính nhỏ hơn 5km so với vị trí hiện tại',
                lat: 21.0368,
                lng: 105.7825,
            },
        };
        const res = createMockRes();
        await publicController.aiSearchPublicRooms(req, res);

        assert.equal(res.statusCode, 200);
        assert.equal(capturedQuery.maxPrice, 3000000);
        assert.equal(capturedQuery.lat, 21.0368);
        assert.equal(capturedQuery.lng, 105.7825);
        assert.equal(capturedQuery.radiusKm, 5);
        assert.equal(capturedQuery.sort, 'nearest');
        assert.deepEqual(res.body.geoContext, {
            lat: 21.0368,
            lng: 105.7825,
            radiusKm: 5,
        });
    });

    it('geocode landmark thành tọa độ để tìm phòng gần trường học/bệnh viện và không lọc SQL LIKE search', async () => {
        aiService.parseNaturalRoomSearch = async () => ({
            city: 'Hà Nội',
            district: null,
            ward: null,
            minPrice: null,
            maxPrice: 4000000,
            minArea: null,
            maxArea: null,
            capacity: null,
            amenities: [],
            search: null,
            nearMe: false,
            radiusKm: null,
            landmark: 'Đại học Bách Khoa',
            sort: 'newest',
            explanation: 'Tìm phòng dưới 4 triệu gần Đại học Bách Khoa.',
        });

        geocoding.geocodeLandmark = async (lm, city) => {
            assert.equal(lm, 'Đại học Bách Khoa');
            assert.equal(city, 'Hà Nội');
            return { lat: 21.0041, lng: 105.8431, displayName: 'ĐH Bách Khoa' };
        };

        let capturedQuery = null;
        bookingService.getPublicRooms = async (q) => {
            capturedQuery = q;
            return { rooms: [], total: 0, page: 1, totalPages: 1 };
        };

        const req = { body: { query: 'tìm phòng gần Đại học Bách Khoa dưới 4 triệu' } };
        const res = createMockRes();
        await publicController.aiSearchPublicRooms(req, res);

        assert.equal(res.statusCode, 200);
        assert.equal(capturedQuery.lat, 21.0041);
        assert.equal(capturedQuery.lng, 105.8431);
        assert.equal(capturedQuery.radiusKm, 5);
        assert.equal(capturedQuery.sort, 'nearest');
        assert.equal(capturedQuery.search, undefined);
    });

    it('fallback về search từ khóa nếu geocode landmark thất bại', async () => {
        aiService.parseNaturalRoomSearch = async () => ({
            city: null,
            district: null,
            ward: null,
            minPrice: null,
            maxPrice: null,
            minArea: null,
            maxArea: null,
            capacity: null,
            amenities: [],
            search: null,
            nearMe: false,
            radiusKm: null,
            landmark: 'Trường XYZ',
            sort: 'newest',
            explanation: 'Tìm phòng gần Trường XYZ.',
        });

        geocoding.geocodeLandmark = async () => null;

        let capturedQuery = null;
        bookingService.getPublicRooms = async (q) => {
            capturedQuery = q;
            return { rooms: [], total: 0, page: 1, totalPages: 1 };
        };

        const req = { body: { query: 'tìm phòng gần Trường XYZ' } };
        const res = createMockRes();
        await publicController.aiSearchPublicRooms(req, res);

        assert.equal(res.statusCode, 200);
        assert.equal(capturedQuery.search, 'Trường XYZ');
        assert.equal(capturedQuery.lat, undefined);
    });
});
