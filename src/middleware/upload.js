const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const storageService = require('../services/storageService');

if (!fs.existsSync('./uploads')) fs.mkdirSync('./uploads');

const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

// Ảnh sự cố lưu riêng ở uploads/support/ (S1). Từ R4 thư mục này KHÔNG còn public:
// ảnh chỉ tải được qua /api/support/:requestId/images/:filename sau khi kiểm quyền.
if (!fs.existsSync('./uploads/support')) fs.mkdirSync('./uploads/support', { recursive: true });
// Ảnh CCCD lưu kèm hợp đồng / tạm trú ở uploads/cccd/, cũng không public:
// chỉ tải qua API hợp đồng sau khi kiểm quyền chủ nhà.
if (!fs.existsSync('./uploads/cccd')) fs.mkdirSync('./uploads/cccd', { recursive: true });
// Ảnh phòng trọ công khai: lưu tại uploads/rooms/, phục vụ qua /api/public/room-images/:filename (tối đa 5 ảnh/phòng)
if (!fs.existsSync('./uploads/rooms')) fs.mkdirSync('./uploads/rooms', { recursive: true });

const fileFilter = (req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
        return cb(new Error('Chỉ chấp nhận ảnh định dạng JPG, PNG hoặc WEBP.'));
    }
    cb(null, true);
};

const makeUpload = (dir, maxFiles = 2) => multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, dir),
        // Tên ngẫu nhiên thay vì Date.now(): hai ảnh upload trong cùng một mili-giây
        // sẽ ghi đè lên nhau, và tên gốc do người dùng đặt có thể chứa ký tự phá đường dẫn.
        filename: (req, file, cb) => {
            const ext = path.extname(file.originalname).toLowerCase();
            cb(null, `${Date.now()}-${crypto.randomUUID()}${ext}`);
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

module.exports = upload;
