const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

describe('Batch 2 TDD: Upload XSS, Public Room Leak, Storage Secret & Cache Del', () => {
    it('[P1-01] upload.js từ chối file .html/.svg giả mạo image/jpeg và kiểm tra magic bytes', () => {
        const upload = require('../src/middleware/upload');
        assert.equal(typeof upload.hasValidImageMagicBytes, 'function', 'Phải export hasValidImageMagicBytes');
        assert.equal(upload.hasValidImageMagicBytes(Buffer.from('<script>alert(1)</script>'), 'image/jpeg'), false);
        assert.equal(upload.hasValidImageMagicBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg'), true);
        assert.equal(upload.hasValidImageMagicBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'), true);
        assert.equal(upload.hasValidImageMagicBytes(Buffer.from('RIFF1234WEBP'), 'image/webp'), true);

        const uploadSrc = fs.readFileSync(path.join(__dirname, '../src/middleware/upload.js'), 'utf8');
        assert.match(uploadSrc, /MIME_TO_EXT/);
        const publicCtrlSrc = fs.readFileSync(path.join(__dirname, '../src/controllers/publicController.js'), 'utf8');
        assert.match(publicCtrlSrc, /X-Content-Type-Options.*nosniff/);
    });

    it('[P1-04] getPublicRoomDetail lọc status=empty, isPlanLocked=false và building.isPlanLocked=false', async () => {
        const Room = require('../src/models/Room');
        const bookingService = require('../src/services/bookingService');
        const origFindOne = Room.findOne;
        let capturedWhere = null;
        let capturedInclude = null;

        Room.findOne = async (opts) => {
            capturedWhere = opts?.where;
            capturedInclude = opts?.include;
            return null;
        };

        try {
            await assert.rejects(
                () => bookingService.getPublicRoomDetail(123),
                (err) => err.statusCode === 404
            );
            assert.deepEqual(capturedWhere, { id: 123, status: 'empty', isPlanLocked: false });
            assert.deepEqual(capturedInclude?.[0]?.where, { isPlanLocked: false });
        } finally {
            Room.findOne = origFindOne;
        }
    });

    it('[P1-04] getPublicLocations lọc Room status=empty, isPlanLocked=false và Building isPlanLocked=false', async () => {
        const Room = require('../src/models/Room');
        const bookingService = require('../src/services/bookingService');
        const origFindAll = Room.findAll;
        let capturedOpts = null;

        Room.findAll = async (opts) => {
            capturedOpts = opts;
            return [];
        };

        try {
            await bookingService.getPublicLocations();
            assert.deepEqual(capturedOpts?.where, { status: 'empty', isPlanLocked: false });
            assert.deepEqual(capturedOpts?.include?.[0]?.where, { isPlanLocked: false });
        } finally {
            Room.findAll = origFindAll;
        }
    });

    it('[P1-07] storageService không có fallback JWT_SECRET cứng và ném lỗi khi thiếu secret', async () => {
        const storageSrc = fs.readFileSync(path.join(__dirname, '../src/services/storageService.js'), 'utf8');
        assert.equal(storageSrc.includes('homesync_secure_storage_token'), false, 'Không được giữ fallback secret cứng');

        const storageService = require('../src/services/storageService');
        const prevSecret = process.env.JWT_SECRET;
        delete process.env.JWT_SECRET;
        try {
            await assert.rejects(() => storageService.getSignedUrl('cccd/test.jpg'));
        } finally {
            if (prevSecret !== undefined) process.env.JWT_SECRET = prevSecret;
        }
    });

    it('[P1-07] buildingService.deleteTenant gọi userCache.del khi khóa tài khoản có lịch sử', () => {
        const src = fs.readFileSync(path.join(__dirname, '../src/services/buildingService.js'), 'utf8');
        const deleteTenantSection = src.slice(src.indexOf('exports.deleteTenant'), src.indexOf('exports.updateBuildingService'));
        assert.match(deleteTenantSection, /userCache\.del/);
    });
});
