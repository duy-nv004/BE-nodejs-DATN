const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const storageService = require('../services/storageService');

if (!fs.existsSync('./uploads')) fs.mkdirSync('./uploads');

const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MIME_TO_EXT = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
};
const ALLOWED_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];

const hasValidImageMagicBytes = (buf, mimetype) => {
    if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
    if (mimetype === 'image/jpeg') {
        return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    }
    if (mimetype === 'image/png') {
        return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
            && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
    }
    if (mimetype === 'image/webp') {
        return buf.length >= 12
            && buf.subarray(0, 4).toString('ascii') === 'RIFF'
            && buf.subarray(8, 12).toString('ascii') === 'WEBP';
    }
    return false;
};

// Ảnh sự cố lưu riêng ở uploads/support/ (S1). Từ R4 thư mục này KHÔNG còn public:
// ảnh chỉ tải được qua /api/support/:requestId/images/:filename sau khi kiểm quyền.
if (!fs.existsSync('./uploads/support')) fs.mkdirSync('./uploads/support', { recursive: true });
// Ảnh CCCD lưu kèm hợp đồng / tạm trú ở uploads/cccd/, cũng không public:
// chỉ tải qua API hợp đồng sau khi kiểm quyền chủ nhà.
if (!fs.existsSync('./uploads/cccd')) fs.mkdirSync('./uploads/cccd', { recursive: true });
// Ảnh phòng trọ công khai: lưu tại uploads/rooms/, phục vụ qua /api/public/room-images/:filename (tối đa 5 ảnh/phòng)
if (!fs.existsSync('./uploads/rooms')) fs.mkdirSync('./uploads/rooms', { recursive: true });

const fileFilter = (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype) || !ALLOWED_EXTS.includes(ext)) {
        return cb(new Error('Chỉ chấp nhận ảnh định dạng JPG, PNG hoặc WEBP.'));
    }
    cb(null, true);
};

const makeUpload = (dir, maxFiles = 2) => multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, dir),
        // Tên ngẫu nhiên + ép đuôi theo MIME allowlist để chặn Stored XSS (.html/.svg)
        filename: (req, file, cb) => {
            const safeExt = MIME_TO_EXT[file.mimetype] || '.jpg';
            cb(null, `${Date.now()}-${crypto.randomUUID()}${safeExt}`);
        }
    }),
    limits: {
        fileSize: 5 * 1024 * 1024,
        files: maxFiles
    },
    fileFilter
});

const wrapCloudinary = (multerInstance, folder) => {
    const handle = (mw) => (req, res, next) => {
        mw(req, res, async (err) => {
            if (err) return next(err);
            try {
                const list = [];
                if (req.file) list.push(req.file);
                if (Array.isArray(req.files)) list.push(...req.files);
                else if (req.files && typeof req.files === 'object') {
                    Object.values(req.files).forEach((arr) => {
                        if (Array.isArray(arr)) list.push(...arr);
                    });
                }
                await Promise.all(
                    list.map(async (file) => {
                        if (file.buffer && !hasValidImageMagicBytes(file.buffer, file.mimetype)) {
                            throw new Error('Nội dung file không khớp định dạng ảnh JPG, PNG hoặc WEBP.');
                        }
                        const uploaded = await storageService.uploadBufferToCloudinary(file.buffer, folder);
                        file.filename = uploaded.secureUrl;
                        file.path = uploaded.secureUrl;
                        file.cloudinaryPublicId = uploaded.publicId;
                    })
                );
                next();
            } catch (uploadErr) {
                next(uploadErr);
            }
        });
    };
    return {
        single: (field) => handle(multerInstance.single(field)),
        array: (field, maxCount) => handle(multerInstance.array(field, maxCount)),
        fields: (fieldsConfig) => handle(multerInstance.fields(fieldsConfig)),
    };
};

const makePersistentUpload = (dir, folder, maxFiles = 2) => {
    if (!storageService.isCloudinaryEnabled()) {
        return makeUpload(dir, maxFiles);
    }
    const memUpload = multer({
        storage: multer.memoryStorage(),
        limits: {
            fileSize: 5 * 1024 * 1024,
            files: maxFiles
        },
        fileFilter
    });
    return wrapCloudinary(memUpload, folder);
};

const upload = makeUpload('uploads/');
upload.support = makePersistentUpload('uploads/support/', 'support');
upload.cccd = makePersistentUpload('uploads/cccd/', 'cccd');
upload.rooms = makePersistentUpload('uploads/rooms/', 'rooms', 5);
upload.hasValidImageMagicBytes = hasValidImageMagicBytes;

const ALLOWED_AUDIO_MIMES = [
    'audio/webm',
    'audio/mp4',
    'audio/mpeg',
    'audio/mp3',
    'audio/wav',
    'audio/x-wav',
    'audio/ogg',
    'audio/x-m4a',
    'audio/aac',
    'video/webm',
];
upload.audio = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 10 * 1024 * 1024,
        files: 1,
    },
    fileFilter: (req, file, cb) => {
        const mime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();
        if (!ALLOWED_AUDIO_MIMES.includes(mime)) {
            return cb(new Error('Định dạng âm thanh không được hỗ trợ (chỉ nhận WEBM, MP4, MP3, WAV, OGG, M4A).'));
        }
        cb(null, true);
    },
});

module.exports = upload;
