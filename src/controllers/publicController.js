const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bookingService = require('../services/bookingService');
const aiService = require('../services/aiService');
const { getRedisClient } = require('../config/redis');
const { sendError } = require('../utils/errors');

const tryExtractUserId = (req) => {
    const authHeader = req.headers?.authorization;
    if (!authHeader?.startsWith('Bearer ')) return null;
    try {
        const decoded = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET);
        return decoded?.id || null;
    } catch {
        return null;
    }
};

exports.getPublicRooms = async (req, res) => {
    try {
        const result = await bookingService.getPublicRooms(req.query);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.aiSearchPublicRooms = async (req, res) => {
    try {
        const rawQuery = String(req.body?.query ?? '').trim();
        if (!rawQuery) {
            return res.status(400).json({ message: 'Vui lòng nhập nội dung tìm kiếm.' });
        }
        if (rawQuery.length > 300) {
            return res.status(400).json({ message: 'Câu tìm kiếm tối đa 300 ký tự.' });
        }

        const page = req.body?.page || 1;
        const limit = req.body?.limit || 24;
        const normalized = rawQuery.toLowerCase().replace(/\s+/g, ' ');
        const cacheKey = `ai:room-search:${crypto.createHash('sha256').update(normalized).digest('hex')}`;

        let filters = null;
        let fallback = false;
        let redis = null;
        try {
            redis = typeof getRedisClient === 'function' ? getRedisClient() : null;
            if (redis) {
                const cached = await redis.get(cacheKey);
                if (cached) filters = JSON.parse(cached);
            }
        } catch {}

        if (!filters) {
            try {
                const locations = await bookingService.getPublicLocations();
                filters = await aiService.parseNaturalRoomSearch(rawQuery, locations);
                if (redis) {
                    try {
                        await redis.set(cacheKey, JSON.stringify(filters), 'EX', 600);
                    } catch {}
                }
            } catch {
                fallback = true;
                filters = {
                    city: null,
                    district: null,
                    ward: null,
                    minPrice: null,
                    maxPrice: null,
                    minArea: null,
                    capacity: null,
                    amenities: [],
                    search: rawQuery,
                    sort: 'newest',
                    explanation: 'Đang tìm theo từ khóa trực tiếp.'
                };
            }
        }

        const queryParams = { page, limit, sort: filters.sort || 'newest' };
        if (filters.city) queryParams.city = filters.city;
        if (filters.district) queryParams.district = filters.district;
        if (filters.ward) queryParams.ward = filters.ward;
        if (filters.minPrice != null) queryParams.minPrice = filters.minPrice;
        if (filters.maxPrice != null) queryParams.maxPrice = filters.maxPrice;
        if (filters.minArea != null) queryParams.minArea = filters.minArea;
        if (filters.capacity != null) queryParams.capacity = filters.capacity;
        if (Array.isArray(filters.amenities) && filters.amenities.length > 0) {
            queryParams.amenity = filters.amenities.join(',');
        }
        if (filters.search) queryParams.search = filters.search;

        const roomResult = await bookingService.getPublicRooms(queryParams);
        res.json({
            ...roomResult,
            appliedFilters: filters,
            explanation: filters.explanation,
            fallback
        });
    } catch (err) {
        sendError(res, err);
    }
};

exports.getPublicLocations = async (req, res) => {
    try {
        const result = await bookingService.getPublicLocations();
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.getPublicRoomDetail = async (req, res) => {
    try {
        const result = await bookingService.getPublicRoomDetail(req.params.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.getRoomImage = async (req, res) => {
    try {
        const filename = path.basename(String(req.params.filename || ''));
        if (!filename) {
            return res.status(400).json({ message: 'Tên ảnh không hợp lệ' });
        }
        const safePath = path.resolve(__dirname, '../../uploads/rooms', filename);
        const roomsDir = path.resolve(__dirname, '../../uploads/rooms');
        if (!safePath.startsWith(roomsDir) || !fs.existsSync(safePath)) {
            return res.status(404).json({ message: 'Không tìm thấy ảnh phòng' });
        }
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.sendFile(safePath);
    } catch (err) {
        sendError(res, err);
    }
};

exports.createPublicBooking = async (req, res) => {
    try {
        const authenticatedUserId = tryExtractUserId(req);
        const result = await bookingService.createPublicBooking(req.body, { authenticatedUserId });
        res.status(201).json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.getPublicBookingStatus = async (req, res) => {
    try {
        const lookupToken = req.query?.token || req.headers?.['x-booking-token'];
        const result = await bookingService.getPublicBookingStatus(req.params.id, lookupToken);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.markBookingTransferred = async (req, res) => {
    try {
        const lookupToken = req.body?.lookupToken || req.body?.token || req.query?.token || req.headers?.['x-booking-token'];
        const result = await bookingService.markBookingTransferred(req.params.id, lookupToken);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// Chủ nhà xem & xử lý danh sách đặt phòng / đặt cọc
exports.getLandlordBookings = async (req, res) => {
    try {
        const result = await bookingService.getLandlordBookings(req.user.id, req.query);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.updateBookingStatus = async (req, res) => {
    try {
        const result = await bookingService.updateBookingStatus(req.user.id, req.params.id, req.body);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// Người thuê xem danh sách yêu cầu đặt phòng / đặt cọc của mình
exports.getTenantBookings = async (req, res) => {
    try {
        const result = await bookingService.getTenantBookings(req.user.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};
