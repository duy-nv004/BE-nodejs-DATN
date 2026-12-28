const OpenAI = require("openai");
const fs = require("fs");
const { createError } = require("../utils/errors");

/**
 * Đọc chỉ số đồng hồ từ văn bản AI trả về. Chỉ chấp nhận ĐÚNG MỘT cụm chữ số
 * nguyên liên tiếp: "12.5" / "123 456" đều từ chối, không bóc hết ký tự rồi
 * parseInt (trước đây "12.5" thành 125, "123 456" thành 123456).
 */
const parseMeterText = (text) => {
    const raw = String(text ?? '').trim();
    if (!raw) throw createError(422, "AI không nhận diện được con số nào.");
    if (/\d+[.,]\d+/.test(raw)) {
        throw createError(422, "AI trả về chỉ số lẫn dấu thập phân. Vui lòng chụp rõ hơn.");
    }
    const groups = raw.match(/\d+/g) || [];
    if (groups.length !== 1) {
        throw createError(422, "AI trả về nhiều dãy số. Vui lòng chụp rõ hơn.");
    }
    const value = parseInt(groups[0], 10);
    // Đồng hồ điện/nước thực tế không quá 8 chữ số; dài hơn là AI đọc sai.
    if (!Number.isFinite(value) || value < 0 || value > 99999999) {
        throw createError(422, "AI không nhận diện được các con số màu đen. Vui lòng chụp rõ hơn.");
    }
    return value;
};

/**
 * Làm sạch thông tin CCCD do AI trả về (T1.12).
 * Mọi trường hợp sau khi lấy chữ số mà digits.length !== 12 đều trả cccdNumber = ''
 * và thêm cảnh báo vào warnings (không tự động padStart thêm số 0).
 */
const normalizeCccdData = (data) => {
    const out = {
        name: String(data?.name ?? '').trim(),
        dob: String(data?.dob ?? '').trim(),
        cccdNumber: '',
        hometown: String(data?.hometown ?? '').trim(),
    };
    const warnings = [];

    const raw = data?.cccdNumber;
    const digits = String(raw ?? '').replace(/\D/g, '');
    if (digits.length === 12) {
        out.cccdNumber = digits;
    } else if (digits.length === 0) {
        warnings.push('Không đọc được số CCCD.');
    } else {
        warnings.push(`Số CCCD chỉ nhận được ${digits.length} chữ số, vui lòng kiểm tra lại.`);
    }

    const dobMatch = out.dob.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!dobMatch) {
        warnings.push('Ngày sinh sai định dạng DD/MM/YYYY.');
        out.dob = '';
    } else {
        const [, dd, mm, yyyy] = dobMatch;
        const d = new Date(+yyyy, +mm - 1, +dd);
        if (d.getFullYear() !== +yyyy || d.getMonth() !== +mm - 1 || d.getDate() !== +dd) {
            warnings.push('Ngày sinh không tồn tại.');
            out.dob = '';
        }
    }
    return { data: out, warnings };
};

/**
 * Ánh xạ lỗi từ OpenAI SDK sang thông báo tiếng Việt thân thiện, không lộ API key/billing (T3.8).
 */
const mapOpenAIError = (err) => {
    const status = err?.status || err?.statusCode;
    if (status === 429) {
        return createError(503, "Hệ thống AI đang quá tải, vui lòng thử lại sau ít phút.");
    }
    if (status === 401 || status === 403) {
        return createError(500, "Dịch vụ AI tạm thời gián đoạn.");
    }
    return null;
};

exports.parseMeterText = parseMeterText;
exports.normalizeCccdData = normalizeCccdData;
exports.mapOpenAIError = mapOpenAIError;

// Khởi tạo client khi cần (không phải lúc require) để test các hàm thuần không
// đòi OPENAI_API_KEY.
let openaiClient = null;
const getOpenAI = () => {
    if (!openaiClient) openaiClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    return openaiClient;
};
exports.__setOpenAIClientForTest = (client) => {
    openaiClient = client;
};

exports.readMeterFromImage = async (fileOrBase64, mimeType = 'image/jpeg') => {
    if (!fileOrBase64) {
        throw createError(400, "Vui lòng upload ảnh đồng hồ");
    }

    const isRawBuffer = Buffer.isBuffer(fileOrBase64);
    const isFileObj = !isRawBuffer && typeof fileOrBase64 === 'object' && fileOrBase64 !== null;
    const filePath = isFileObj ? fileOrBase64.path : null;
    const resolvedMime = (isFileObj ? (mimeType !== 'image/jpeg' ? mimeType : fileOrBase64.mimetype) : mimeType) || 'image/jpeg';

    try {
        let base64Image;
        if (isRawBuffer) {
            base64Image = fileOrBase64.toString("base64");
        } else if (isFileObj) {
            if (fileOrBase64.buffer) {
                base64Image = Buffer.from(fileOrBase64.buffer).toString("base64");
            } else {
                base64Image = Buffer.from(fs.readFileSync(fileOrBase64.path)).toString("base64");
            }
        } else if (typeof fileOrBase64 === 'string' && fs.existsSync(fileOrBase64)) {
            base64Image = Buffer.from(fs.readFileSync(fileOrBase64)).toString("base64");
        } else {
            base64Image = String(fileOrBase64);
        }

        const response = await getOpenAI().chat.completions.create({
            model: "gpt-4o-mini",
            messages: [
                {
                    role: "user",
                    content: [
                        { 
                            type: "text", 
                            text: `Bạn là chuyên gia đọc chỉ số đồng hồ điện nước chuyên nghiệp.
                                   Hãy nhìn vào dãy số hiển thị trên mặt đồng hồ trong ảnh.
                                   QUY TẮC ĐỌC SỐ DUY NHẤT:
                                   1. Chỉ nhận diện và đọc các chữ số nằm trong ô màu ĐEN hoặc trên nền ĐEN/TRẮNG (phần số nguyên).
                                   2. TUYỆT ĐỐI BỎ QUA (KHÔNG ĐỌC) bất kỳ chữ số nào nằm trong ô màu ĐỎ hoặc có ký tự màu đỏ (phần thập phân).
                                   3. Không quan tâm đó là đồng hồ điện (kWh) hay nước (m3), luôn áp dụng quy tắc bỏ số đỏ.
                                   4. Chỉ trả về DUY NHẤT con số nguyên tìm được, không thêm bất kỳ văn bản, đơn vị hay lời giải thích nào.` 
                        },
                        {
                            type: "image_url",
                            image_url: {
                                url: `data:${resolvedMime};base64,${base64Image}`,
                                detail: "high"
                            },
                        },
                    ],
                },
            ],
            max_tokens: 10,
        });

        // Xóa file tạm ngay lập tức
        if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);

        const aiText = response.choices[0].message.content.trim();
        const readingValue = parseMeterText(aiText);

        return {
            message: "AI đã trích xuất chỉ số (phần số đen) thành công",
            readingValue,
            raw: aiText
        };

    } catch (err) {
        if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
        const mapped = mapOpenAIError(err);
        if (mapped) throw mapped;
        console.error("OpenAI Service Error:", err);
        throw err;
    }
};

exports.readCccdFromImage = async (filesOrFile) => {
    let files = [];
    if (Array.isArray(filesOrFile)) {
        files = filesOrFile;
    } else if (filesOrFile) {
        files = [filesOrFile];
    }

    if (files.length === 0) {
        throw createError(400, "Vui lòng upload ảnh căn cước công dân");
    }

    try {
        const imageContent = files.map(file => {
            const base64Image = Buffer.from(fs.readFileSync(file.path)).toString("base64");
            const mime = file.mimetype || 'image/jpeg';
            return {
                type: "image_url",
                image_url: {
                    url: `data:${mime};base64,${base64Image}`,
                    detail: "high"
                }
            };
        });

        const response = await getOpenAI().chat.completions.create({
            model: "gpt-4o-mini",
            messages: [
                {
                    role: "user",
                    content: [
                        { 
                            type: "text", 
                            text: `Bạn là một trợ lý AI chuyên nghiệp về trích xuất thông tin từ ảnh thẻ Căn cước công dân (CCCD) Việt Nam.
                                   Bạn có thể nhận được 1 hoặc 2 ảnh thể hiện mặt trước và/hoặc mặt sau của CCCD.
                                   Hãy phân tích tất cả các ảnh thẻ CCCD được cung cấp và tổng hợp trả về thông tin dưới dạng JSON duy nhất.
                                   Các trường thông tin cần trích xuất bao gồm:
                                   1. name: Họ và tên (chữ in hoa có dấu, ví dụ: "TẠ ĐÌNH CƯỜNG")
                                   2. dob: Ngày tháng năm sinh (định dạng DD/MM/YYYY, ví dụ: "17/12/2004")
                                   3. cccdNumber: Số CCCD, chuỗi đủ 12 chữ số kể cả các số 0 ở đầu (ví dụ: "001204012345"), không cắt bớt
                                   4. hometown: Nơi thường trú hoặc Quê quán (ví dụ: "Hồng Giang, Lục Ngạn, Bắc Giang")
                                   
                                   YÊU CẦU QUAN TRỌNG:
                                   - Trả về dữ liệu dưới dạng JSON thuần túy, không có thẻ code block markdown (không có \`\`\`json ... \`\`\`), không có dòng thừa.
                                   - Chỉ trả về đúng cấu trúc JSON sau:
                                   {
                                     "name": "...",
                                     "dob": "...",
                                     "cccdNumber": "...",
                                     "hometown": "..."
                                   }
                                   - Nếu không đọc được trường nào, trả về chuỗi rỗng "".`
                        },
                        ...imageContent
                    ],
                },
            ],
            max_tokens: 500,
        });

        // Xóa file tạm ngay lập tức
        files.forEach(file => {
            if (file?.path && fs.existsSync(file.path)) fs.unlinkSync(file.path);
        });

        const aiText = response.choices[0].message.content.trim();
        
        // Clean JSON formatting
        let jsonText = aiText;
        if (jsonText.startsWith("```")) {
            jsonText = jsonText.replace(/^```json\s*/, "").replace(/```$/, "").trim();
        }

        const data = JSON.parse(jsonText);
        // Số CCCD luôn là chuỗi 12 chữ số: sai độ dài thì để trống + cảnh báo cho UI.
        const normalized = normalizeCccdData(data);
        return {
            message: "AI đã trích xuất thông tin CCCD thành công",
            ...normalized
        };

    } catch (err) {
        files.forEach(file => {
            if (file?.path && fs.existsSync(file.path)) fs.unlinkSync(file.path);
        });
        const mapped = mapOpenAIError(err);
        if (mapped) throw mapped;
        console.error("OpenAI scanCccd Error:", err);
        throw createError(422, "Không thể nhận diện được thông tin từ ảnh căn cước công dân này. Vui lòng chụp rõ và vuông góc hơn.");
    }
};

const AUDIO_EXT_MAP = {
    'audio/webm': 'webm',
    'video/webm': 'webm',
    'audio/mp4': 'mp4',
    'audio/x-m4a': 'm4a',
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/ogg': 'ogg',
    'audio/aac': 'aac',
};

/**
 * Chuyển giọng nói (audio buffer) sang văn bản tiếng Việt bằng OpenAI Whisper.
 */
exports.transcribeAudio = async (file) => {
    if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
        throw createError(400, "Vui lòng gửi file âm thanh hợp lệ.");
    }

    const mime = String(file.mimetype || 'audio/webm').split(';')[0].trim().toLowerCase();
    const ext = AUDIO_EXT_MAP[mime] || 'webm';
    const filename = file.originalname || `voice.${ext}`;

    try {
        const audioFile = typeof OpenAI.toFile === 'function'
            ? await OpenAI.toFile(file.buffer, filename, { type: mime })
            : file;

        const transcription = await getOpenAI().audio.transcriptions.create({
            file: audioFile,
            model: "whisper-1",
            language: "vi",
            prompt: "Ghi chỉ số điện kWh, chỉ số nước m3, phòng trọ 101, 102, 201, hóa đơn, hợp đồng, HomeSync."
        });

        const text = String(transcription?.text || '').trim();
        if (!text) {
            throw createError(422, "Không nhận diện được giọng nói rõ ràng. Vui lòng nói lại gần micro hơn.");
        }
        return { text };
    } catch (err) {
        if (err?.statusCode) throw err;
        const mapped = mapOpenAIError(err);
        if (mapped) throw mapped;
        console.error("OpenAI Whisper Error:", err);
        throw createError(502, "Không thể chuyển giọng nói thành văn bản lúc này, vui lòng thử lại.");
    }
};

const ALLOWED_SEARCH_SORTS = new Set(['newest', 'price_asc', 'price_desc']);

const toOptionalPositiveNum = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
};

/**
 * Phân tích câu tìm phòng tự nhiên sang bộ lọc truy vấn DB (JSON có kiểm soát).
 */
exports.parseNaturalRoomSearch = async (queryText, availableLocations = {}) => {
    const query = String(queryText ?? '').trim();
    if (!query) {
        throw createError(400, "Vui lòng nhập nội dung tìm kiếm.");
    }
    if (query.length > 300) {
        throw createError(400, "Câu tìm kiếm tối đa 300 ký tự.");
    }

    const citiesHint = Array.isArray(availableLocations?.cities) && availableLocations.cities.length > 0
        ? `Các tỉnh/thành phố phổ biến trong hệ thống: ${availableLocations.cities.slice(0, 15).map((c) => c.name || c).join(', ')}.`
        : '';

    try {
        const response = await getOpenAI().chat.completions.create({
            model: "gpt-4o-mini",
            response_format: { type: "json_object" },
            temperature: 0.1,
            max_tokens: 300,
            messages: [
                {
                    role: "system",
                    content: `Bạn là bộ phân tích truy vấn tìm phòng trọ tại Việt Nam.
Hãy chuyển câu tìm kiếm tự nhiên thành JSON với ĐÚNG các trường sau (không thêm trường lạ):
{
  "city": string hoặc null (ví dụ "Hà Nội", "TP. Hồ Chí Minh"),
  "district": string hoặc null (ví dụ "Quận Cầu Giấy", "Quận 1"),
  "ward": string hoặc null,
  "minPrice": number (VND/tháng) hoặc null,
  "maxPrice": number (VND/tháng, ví dụ "3.5 triệu" -> 3500000) hoặc null,
  "minArea": number (m2) hoặc null,
  "maxArea": number (m2) hoặc null,
  "capacity": integer (số người ở tối thiểu) hoặc null,
  "amenities": mảng string tiện ích (ví dụ ["Điều hòa", "Wifi", "Nóng lạnh", "Tủ lạnh", "Máy giặt", "Ban công", "Chỗ để xe"]),
  "nearMe": boolean (true nếu người dùng muốn tìm quanh "vị trí hiện tại", "vị trí của tôi", "gần đây", "quanh đây"),
  "radiusKm": number (số km bán kính nếu có, ví dụ "bán kính nhỏ hơn 5km" -> 5) hoặc null,
  "landmark": string tên trường học, bệnh viện, địa danh cụ thể nếu tìm gần nơi đó (ví dụ "Đại học Bách Khoa", "Bệnh viện Bạch Mai") hoặc null,
  "search": string từ khóa tên đường/tòa nhà bổ sung hoặc null (KHÔNG đưa cụm "vị trí hiện tại", "bán kính X km", hay tên landmark đã tách vào search),
  "sort": "newest" | "price_asc" | "price_desc",
  "explanation": string giải thích ngắn gọn (1 câu tiếng Việt) những tiêu chí bạn đã hiểu
}
${citiesHint}
Chỉ trả về JSON hợp lệ.`
                },
                { role: "user", content: query }
            ]
        });

        const rawContent = response?.choices?.[0]?.message?.content || '{}';
        const parsed = JSON.parse(rawContent);

        const amenities = Array.isArray(parsed.amenities)
            ? parsed.amenities.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8)
            : [];
        const rawCap = toOptionalPositiveNum(parsed.capacity);

        return {
            city: parsed.city ? String(parsed.city).trim() : null,
            district: parsed.district ? String(parsed.district).trim() : null,
            ward: parsed.ward ? String(parsed.ward).trim() : null,
            minPrice: toOptionalPositiveNum(parsed.minPrice),
            maxPrice: toOptionalPositiveNum(parsed.maxPrice),
            minArea: toOptionalPositiveNum(parsed.minArea),
            maxArea: toOptionalPositiveNum(parsed.maxArea),
            capacity: rawCap && Number.isInteger(rawCap) && rawCap >= 1 ? rawCap : null,
            amenities,
            nearMe: Boolean(parsed.nearMe),
            radiusKm: toOptionalPositiveNum(parsed.radiusKm),
            landmark: parsed.landmark ? String(parsed.landmark).trim() : null,
            search: parsed.search ? String(parsed.search).trim() : null,
            sort: ALLOWED_SEARCH_SORTS.has(parsed.sort) ? parsed.sort : 'newest',
            explanation: String(parsed.explanation || 'Đã lọc phòng theo yêu cầu của bạn.').trim()
        };
    } catch (err) {
        if (err?.statusCode) throw err;
        const mapped = mapOpenAIError(err);
        if (mapped) throw mapped;
        console.error("OpenAI parseNaturalRoomSearch Error:", err);
        throw createError(502, "Không thể phân tích câu tìm kiếm lúc này.");
    }
};

/**
 * Sinh tiêu đề và mô tả phòng chuẩn SEO hoặc tối ưu đăng Facebook/Zalo.
 */
exports.generateRoomDescription = async (payload) => {
    if (!payload || typeof payload !== 'object' || (!payload.roomNumber && !payload.price && !payload.area)) {
        throw createError(400, "Vui lòng nhập ít nhất số phòng, giá thuê hoặc diện tích để AI viết mô tả.");
    }

    const tone = payload.tone === 'social' ? 'social' : 'public_seo';
    const amenities = Array.isArray(payload.amenities)
        ? payload.amenities.filter(Boolean).join(', ')
        : String(payload.amenities || '').trim();

    const styleGuide = tone === 'social'
        ? "Phong cách đăng bài Facebook/Zalo: tiêu đề thu hút chú ý, mô tả có bullet gọn gàng, dùng emoji vừa phải (tối đa 4-5 icon), kết thúc bằng lời kêu gọi xem phòng."
        : "Phong cách đăng trang Public chuẩn SEO: chuyên nghiệp, rõ ràng, không lạm dụng emoji, nhấn mạnh vị trí, giá, diện tích, tiện ích và phù hợp cho người thuê.";

    const infoLines = [
        payload.roomNumber ? `Số phòng: ${payload.roomNumber}` : null,
        payload.buildingName ? `Tòa nhà: ${payload.buildingName}` : null,
        payload.address ? `Địa chỉ: ${payload.address}` : null,
        payload.district || payload.city ? `Khu vực: ${[payload.district, payload.city].filter(Boolean).join(', ')}` : null,
        payload.price ? `Giá thuê: ${Number(payload.price).toLocaleString('vi-VN')} VND/tháng` : null,
        payload.depositAmount ? `Tiền cọc: ${Number(payload.depositAmount).toLocaleString('vi-VN')} VND` : null,
        payload.area ? `Diện tích: ${payload.area} m2` : null,
        payload.capacity ? `Sức chứa: ${payload.capacity} người` : null,
        amenities ? `Tiện ích: ${amenities}` : null,
        payload.highlights ? `Điểm nổi bật thêm: ${payload.highlights}` : null,
    ].filter(Boolean).join('\n');

    try {
        const response = await getOpenAI().chat.completions.create({
            model: "gpt-4o-mini",
            response_format: { type: "json_object" },
            temperature: 0.7,
            max_tokens: 450,
            messages: [
                {
                    role: "system",
                    content: `Bạn là chuyên gia viết tin cho thuê phòng trọ tại Việt Nam.
${styleGuide}
Chỉ sử dụng thông tin được cung cấp, KHÔNG tự bịa giá hay tiện ích không có.
Trả về JSON đúng định dạng: { "title": "tiêu đề ngắn gọn <= 90 ký tự", "description": "nội dung mô tả hoàn chỉnh (120-250 từ)" }.`
                },
                { role: "user", content: infoLines }
            ]
        });

        const rawContent = response?.choices?.[0]?.message?.content || '{}';
        const parsed = JSON.parse(rawContent);
        const title = String(parsed.title || '').trim();
        const description = String(parsed.description || '').trim();

        if (!description) {
            throw createError(502, "AI chưa tạo được nội dung phù hợp, vui lòng thử lại.");
        }
        return { title, description };
    } catch (err) {
        if (err?.statusCode) throw err;
        const mapped = mapOpenAIError(err);
        if (mapped) throw mapped;
        console.error("OpenAI generateRoomDescription Error:", err);
        throw createError(502, "Không thể tạo mô tả phòng lúc này, vui lòng thử lại.");
    }
};
