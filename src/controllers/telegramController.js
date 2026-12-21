const { Op } = require("sequelize");
const User = require("../models/User");
const Role = require("../models/Role");
const Contract = require("../models/Contract");
const Room = require("../models/Room");
const Building = require("../models/Building");
const Invoice = require("../models/Invoice");
const MeterReading = require("../models/MeterReading");
const SupportRequest = require("../models/SupportRequest");
const PlanUpgradeRequest = require("../models/PlanUpgradeRequest");
const SePayEvent = require("../models/SePayEvent");
const LandlordTicket = require("../models/LandlordTicket");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const axios = require("axios");
const supportService = require("../services/supportService");
const invoiceService = require("../services/invoiceService");
const meterService = require("../services/meterService");
const aiService = require("../services/aiService");
const storageService = require("../services/storageService");
const { getRedisClient } = require("../config/redis");

const SEVERITY_LABELS = {
  low: '🟢 Thấp',
  medium: '🟡 Trung bình',
  high: '🔴 Cao'
};

const downloadTelegramPhotoBuffer = async (photoArray) => {
  const largestPhoto = photoArray[photoArray.length - 1];
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const fileMeta = await axios.get(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(largestPhoto.file_id)}`);
  const filePath = fileMeta?.data?.result?.file_path;
  if (!filePath) throw new Error('Không lấy được file_path từ Telegram');
  const fileResp = await axios.get(`https://api.telegram.org/file/bot${token}/${filePath}`, { responseType: 'arraybuffer' });
  return Buffer.from(fileResp.data);
};

const saveTelegramSupportImage = async (buffer) => {
  if (storageService.isCloudinaryEnabled()) {
    const uploaded = await storageService.uploadBufferToCloudinary(buffer, 'support');
    return uploaded.secureUrl;
  }
  const supportDir = path.resolve(__dirname, '../../uploads/support');
  if (!fs.existsSync(supportDir)) fs.mkdirSync(supportDir, { recursive: true });
  const filename = `${Date.now()}-${crypto.randomUUID()}.jpg`;
  await fs.promises.writeFile(path.join(supportDir, filename), buffer);
  return `uploads/support/${filename}`;
};

const submitTenantIssueReport = async ({ chatId, userId, roomId, description, severity = 'medium', images = [] }) => {
  let newRequest;
  let createResult;
  try {
    createResult = await supportService.createTenantRequest(userId, {
      description,
      roomId,
      severity,
      images
    });
    newRequest = createResult.supportRequest;
  } catch (err) {
    await sendTelegramMessage(chatId, `❌ ${err.statusCode ? err.message : 'Không thể gửi báo hỏng, vui lòng thử lại.'}`);
    return;
  }

  await sendTelegramMessage(chatId, "✅ Đã gửi báo hỏng thành công đến chủ nhà!");

  if (!createResult?.telegramNotified) {
    const room = await Room.findByPk(roomId, {
      include: {
        model: Building,
        as: 'building',
        include: { model: User, as: 'landlord' }
      }
    });

    if (room?.building?.landlord?.telegramChatId) {
      const landlordChatId = room.building.landlord.telegramChatId;
      const sevText = SEVERITY_LABELS[severity] || SEVERITY_LABELS.medium;
      const imgLine = images.length > 0 ? `\n📷 Ảnh đính kèm: ${images.length} ảnh` : '';
      const landlordMessage = `🚨 **KHÁCH THUÊ PHÒNG ${escMd(room.roomNumber)} BÁO HỎNG!**\n` +
        `🏢 Tòa nhà: ${escMd(room.building.name)}\n` +
        `⚠️ Mức độ: ${sevText}\n` +
        `🔧 Nội dung sự cố: *"${escMd(description)}"*${imgLine}\n\n` +
        `Hãy cập nhật tiến trình xử lý dưới đây:`;

      const landlordActionMarkup = {
        inline_keyboard: [
          [
            { text: "🛠️ Đang sửa", callback_data: `landlord_status_repairing_${newRequest.id}` },
            { text: "✅ Đã xong", callback_data: `landlord_status_resolved_${newRequest.id}` }
          ]
        ]
      };

      await sendTelegramMessage(landlordChatId, landlordMessage, landlordActionMarkup);
    }
  }
};

const escMd = (text) =>
  typeof supportService.escapeTelegramMarkdown === "function"
    ? supportService.escapeTelegramMarkdown(text)
    : String(text ?? "").replace(/([_*\[\]`])/g, "\\$1");

if (!process.env.TELEGRAM_WEBHOOK_SECRET) {
  console.warn(process.env.NODE_ENV === 'production'
    ? '⚠️  [telegramController] TELEGRAM_WEBHOOK_SECRET chưa được cấu hình — webhook Telegram sẽ từ chối mọi yêu cầu ở production.'
    : '⚠️  [telegramController] TELEGRAM_WEBHOOK_SECRET chưa được cấu hình — webhook Telegram đang mở công khai (chỉ chấp nhận ở môi trường dev).');
}

// Lưu trữ session tạm thời cho việc báo hỏng trên Redis (fallback MemoryRedisStore)
// Key: tg:session:<chatId>, Value JSON: { userId, roomId, step }
const SESSION_TTL_SEC = 10 * 60;
const SESSION_PREFIX = "tg:session:";

const setSession = async (chatId, data) => {
  try {
    const client = getRedisClient();
    await client.set(`${SESSION_PREFIX}${chatId}`, JSON.stringify(data), "EX", SESSION_TTL_SEC);
  } catch (err) {
    console.warn("[telegramController] Lỗi lưu session Redis:", err.message);
  }
};

const getSession = async (chatId) => {
  try {
    const client = getRedisClient();
    const raw = await client.get(`${SESSION_PREFIX}${chatId}`);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

const deleteSession = async (chatId) => {
  try {
    const client = getRedisClient();
    await client.del(`${SESSION_PREFIX}${chatId}`);
  } catch {
    // Bỏ qua nếu Redis lỗi
  }
};

// Helper gửi tin nhắn
const sendTelegramMessage = async (chatId, text, replyMarkup = null) => {
  const payload = {
    chat_id: chatId,
    text: text,
    parse_mode: "Markdown",
  };
  if (replyMarkup) {
    payload.reply_markup = replyMarkup;
  }
  try {
    await axios.post(
      `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      payload
    );
  } catch (err) {
    console.error("Lỗi gửi tin nhắn Telegram:", err.response ? err.response.data : err.message);
  }
};

// Helper gửi ảnh (cho VietQR code)
const sendTelegramPhoto = async (chatId, photoUrl, caption, replyMarkup = null) => {
  const payload = {
    chat_id: chatId,
    photo: photoUrl,
    caption: caption,
    parse_mode: "Markdown",
  };
  if (replyMarkup) {
    payload.reply_markup = replyMarkup;
  }
  try {
    await axios.post(
      `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendPhoto`,
      payload
    );
  } catch (err) {
    console.error("Lỗi gửi ảnh Telegram:", err.response ? err.response.data : err.message);
  }
};

// Ẩn/cập nhật inline keyboard sau khi người dùng đã bấm nút để tránh bấm nhầm lặp lại
const editTelegramReplyMarkup = async (chatId, messageId, replyMarkup = { inline_keyboard: [] }) => {
  if (!chatId || !messageId) return;
  try {
    await axios.post(
      `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/editMessageReplyMarkup`,
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: replyMarkup,
      }
    );
  } catch (err) {
    console.warn("Lỗi cập nhật nút Telegram:", err.response?.data?.description || err.message);
  }
};

const MENU_CALLBACKS = new Set([
  "landlord_revenue",
  "landlord_rooms",
  "landlord_pending_issues",
  "landlord_notify_meter",
  "tenant_invoice",
  "tenant_contract",
  "tenant_report_issue",
  "tenant_landlord",
  "admin_stats",
  "admin_upgrades",
  "admin_sepay",
  "admin_tickets",
  "show_help",
]);

// Danh sách lệnh Telegram hiển thị ở nút Menu theo từng vai trò
const ROLE_COMMANDS = {
  landlord: [
    { command: "menu", description: "Mở bảng nút bấm nhanh" },
    { command: "doanhthu", description: "Xem doanh thu tháng hiện tại" },
    { command: "phongtrong", description: "Thống kê phòng trống" },
    { command: "suco", description: "Sự cố chờ xử lý" },
    { command: "nhacchotso", description: "Nhắc khách chụp số điện nước" },
    { command: "help", description: "Xem mục lục lệnh Chủ nhà" }
  ],
  tenant: [
    { command: "menu", description: "Mở bảng nút bấm nhanh" },
    { command: "hoadon", description: "Xem hóa đơn hiện tại & VietQR" },
    { command: "hopdong", description: "Xem chi tiết hợp đồng" },
    { command: "baohong", description: "Báo hỏng thiết bị" },
    { command: "chunha", description: "Thông tin liên hệ chủ nhà" },
    { command: "help", description: "Xem mục lục lệnh Khách thuê" }
  ],
  admin: [
    { command: "menu", description: "Mở bảng nút bấm nhanh" },
    { command: "thongke", description: "Thống kê tổng quan hệ thống" },
    { command: "nangcap", description: "Yêu cầu nâng cấp gói" },
    { command: "sepay", description: "Nhật ký đối soát SePay" },
    { command: "khieunai", description: "Ticket kháng nghị chờ xử lý" },
    { command: "help", description: "Xem mục lục lệnh Quản trị viên" }
  ]
};

const syncChatCommands = async (chatId, roleName) => {
  const commands = ROLE_COMMANDS[roleName];
  if (!commands) return;
  try {
    await axios.post(
      `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/setMyCommands`,
      {
        commands,
        scope: { type: "chat", chat_id: String(chatId) }
      }
    );
  } catch (err) {
    console.warn("[telegramController] Lỗi đồng bộ setMyCommands:", err.response ? err.response.data : err.message);
  }
};

const getRoleGuideText = (roleName) => {
  if (roleName === "landlord") {
    return (
      `📋 **MỤC LỤC LỆNH (Chủ nhà)**\n` +
      `- /menu — Mở bảng nút bấm nhanh\n` +
      `- /doanhthu — Xem doanh thu tháng này\n` +
      `- /phongtrong — Thống kê phòng trống\n` +
      `- /suco — Xem sự cố đang chờ xử lý\n` +
      `- /nhacchotso — Nhắc khách chụp ảnh đồng hồ điện nước\n` +
      `- /help — Xem lại mục lục lệnh`
    );
  }
  if (roleName === "tenant") {
    return (
      `📋 **MỤC LỤC LỆNH (Khách thuê)**\n` +
      `- /menu — Mở bảng nút bấm nhanh\n` +
      `- /hoadon — Xem hóa đơn hiện tại & mã VietQR\n` +
      `- /hopdong — Xem chi tiết hợp đồng thuê\n` +
      `- /baohong — Gửi báo hỏng thiết bị\n` +
      `- /chunha — Xem thông tin liên hệ chủ nhà\n` +
      `- /help — Xem lại mục lục lệnh`
    );
  }
  if (roleName === "admin") {
    return (
      `📋 **MỤC LỤC LỆNH (Quản trị viên)**\n` +
      `- /menu — Mở bảng nút bấm nhanh\n` +
      `- /thongke — Thống kê tổng quan hệ thống\n` +
      `- /nangcap — Yêu cầu nâng cấp gói gần nhất\n` +
      `- /sepay — Nhật ký đối soát webhook SePay\n` +
      `- /khieunai — Ticket kháng nghị chờ xử lý\n` +
      `- /help — Xem lại mục lục lệnh`
    );
  }
  return `📋 **MỤC LỤC LỆNH**\n- /menu — Mở bảng nút bấm\n- /help — Xem hướng dẫn`;
};

// Định nghĩa bàn phím chức năng (Menu)
const getMenuMarkup = (roleName) => {
  if (roleName === "landlord") {
    return {
      inline_keyboard: [
        [
          { text: "📊 Doanh thu", callback_data: "landlord_revenue" },
          { text: "🏢 Phòng trống", callback_data: "landlord_rooms" }
        ],
        [
          { text: "🔧 Sự cố chờ", callback_data: "landlord_pending_issues" },
          { text: "📸 Nhắc chốt số", callback_data: "landlord_notify_meter" }
        ],
        [
          { text: "❓ Mục lục lệnh", callback_data: "show_help" }
        ]
      ]
    };
  } else if (roleName === "tenant") {
    return {
      inline_keyboard: [
        [
          { text: "💵 Hóa đơn", callback_data: "tenant_invoice" },
          { text: "📜 Hợp đồng", callback_data: "tenant_contract" }
        ],
        [
          { text: "🔧 Báo sự cố", callback_data: "tenant_report_issue" },
          { text: "📞 Chủ nhà", callback_data: "tenant_landlord" }
        ],
        [
          { text: "❓ Mục lục lệnh", callback_data: "show_help" }
        ]
      ]
    };
  } else if (roleName === "admin") {
    return {
      inline_keyboard: [
        [
          { text: "📊 Thống kê", callback_data: "admin_stats" },
          { text: "⬆️ Nâng cấp", callback_data: "admin_upgrades" }
        ],
        [
          { text: "💳 Log SePay", callback_data: "admin_sepay" },
          { text: "🎫 Kháng nghị", callback_data: "admin_tickets" }
        ],
        [
          { text: "❓ Mục lục lệnh", callback_data: "show_help" }
        ]
      ]
    };
  }
  return null;
};

exports.handleWebhook = async (req, res) => {
  // Xác thực nguồn gọi: Telegram gửi kèm header này khi setWebhook có secret_token.
  // Thiếu bước này, bất kỳ ai cũng POST được payload giả để gán chat Telegram của
  // họ vào tài khoản người khác, hoặc đổi trạng thái sự cố của chủ nhà khác.
  // Production bắt buộc có secret; dev được bỏ qua để thử nhanh (đã cảnh báo lúc khởi động).
  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!webhookSecret && process.env.NODE_ENV === 'production') {
    console.warn('⚠️ [Telegram Webhook] Từ chối: production chưa cấu hình TELEGRAM_WEBHOOK_SECRET!');
    return res.status(401).send('Unauthorized');
  }
  if (webhookSecret && req.headers['x-telegram-bot-api-secret-token'] !== webhookSecret) {
    console.warn('⚠️ [Telegram Webhook] Truy cập không hợp lệ - sai hoặc thiếu secret token!');
    return res.status(401).send('Unauthorized');
  }

  try {
    const { message, callback_query } = req.body;

    // 1. XỬ LÝ SỰ KIỆN CLICK NÚT BẤM (CALLBACK QUERY)
    if (callback_query) {
      const chatId = callback_query.message.chat.id;
      const messageId = callback_query.message.message_id;
      const callbackData = callback_query.data;

      // Tìm người dùng liên kết với telegramChatId này
      const user = await User.findOne({
        where: { telegramChatId: chatId.toString() },
        include: { model: Role, as: 'roleData' }
      });

      if (!user) {
        await sendTelegramMessage(chatId, "⚠️ Tài khoản Telegram của bạn chưa được liên kết. Vui lòng đăng nhập hệ thống Web và nhấn 'Kết nối Telegram'.");
        return res.status(200).send("OK");
      }

      const roleName = user.roleData ? user.roleData.name : null;

      // Ẩn ngay nút hành động 1 lần (không ẩn bảng /menu hoặc nút sự cố xử lý riêng bên dưới)
      if (messageId && !MENU_CALLBACKS.has(callbackData) && !callbackData.startsWith("landlord_status_")) {
        await editTelegramReplyMarkup(chatId, messageId);
      }

      // --- XỬ LÝ HÀNH ĐỘNG HỦY THAO TÁC / XEM MỤC LỤC ---
      if (callbackData === "cancel_action") {
        await deleteSession(chatId.toString());
        await sendTelegramMessage(chatId, "❌ Đã hủy thao tác.");
        return res.status(200).send("OK");
      }
      if (callbackData === "show_help") {
        await sendTelegramMessage(chatId, getRoleGuideText(roleName), getMenuMarkup(roleName));
        return res.status(200).send("OK");
      }

      // --- XỬ LÝ HÀNH ĐỘNG CỦA KHÁCH THUÊ ---
      if (roleName === "tenant") {
        if (callbackData === "tenant_invoice") {
          // Khách thuê nhiều phòng: gửi hóa đơn mới nhất của từng phòng
          const contracts = await Contract.findAll({
            where: { tenantId: user.id, status: 'active' },
            order: [['id', 'ASC']],
            include: [{ model: Room, as: 'room', attributes: ['roomNumber'] }]
          });
          if (contracts.length === 0) {
            await sendTelegramMessage(chatId, "⚠️ Bạn hiện chưa có hợp đồng thuê phòng nào hoạt động trên hệ thống.");
            return res.status(200).send("OK");
          }

          const formatMoney = (amount) => Number(amount).toLocaleString('vi-VN');
          const { Op } = require('sequelize');
          const allInvoices = await Invoice.findAll({
            where: { contractId: { [Op.in]: contracts.map(c => c.id) } },
            order: [['year', 'ASC'], ['month', 'ASC']]
          });
          const invoicesByContract = new Map();
          for (const inv of allInvoices || []) {
            if (!invoicesByContract.has(inv.contractId)) {
              invoicesByContract.set(inv.contractId, []);
            }
            invoicesByContract.get(inv.contractId).push(inv);
          }

          for (const contract of contracts) {
            const roomLabel = contracts.length > 1 ? ` - PHÒNG ${escMd(contract.room?.roomNumber)}` : '';
            const contractInvoices = invoicesByContract.get(contract.id) || [];

            if (contractInvoices.length === 0) {
              await sendTelegramMessage(chatId, `📅 Phòng ${escMd(contract.room?.roomNumber || '')} chưa được tạo hóa đơn nào.`);
              continue;
            }

            // Nếu có hóa đơn chưa thanh toán, hiển thị TẤT CẢ các hóa đơn chưa thanh toán;
            // nếu đã thanh toán hết thì hiển thị hóa đơn mới nhất.
            const unpaidInvoices = contractInvoices.filter(inv => !inv.isPaid);
            const toShow = unpaidInvoices.length > 0
              ? unpaidInvoices
              : [contractInvoices[contractInvoices.length - 1]];

            for (const inv of toShow) {
              const msg = `🔔 **HÓA ĐƠN THÁNG ${inv.month}/${inv.year}${roomLabel}**\n` +
                `----------------------------------\n` +
                `💰 **Tổng tiền:** ${formatMoney(inv.totalAmount)} VNĐ\n` +
                `📌 **Trạng thái:** ${inv.isPaid ? '🟢 Đã thanh toán' : '🔴 Chưa thanh toán'}\n\n` +
                `📍 **Chi tiết:**\n` +
                `- Tiền phòng: ${formatMoney(inv.roomPrice)} VNĐ\n` +
                `- Tiền điện: ${formatMoney(inv.electricityTotal)} VNĐ\n` +
                `- Tiền nước: ${formatMoney(inv.waterTotal)} VNĐ\n` +
                `- Tiền dịch vụ: ${formatMoney(inv.serviceTotal)} VNĐ`;

              if (inv.isPaid) {
                await sendTelegramMessage(chatId, msg);
              } else {
                const qrCodeUrl = inv.qrCodeUrl;
                if (qrCodeUrl) {
                  await sendTelegramPhoto(chatId, qrCodeUrl, msg + `\n\n📸 *Quét mã QR để thanh toán nhanh:*`);
                } else {
                  await sendTelegramMessage(chatId, msg + `\n\n*(Chưa có mã QR thanh toán)*`);
                }
              }
            }
          }
        }
        
        else if (callbackData === "tenant_contract") {
          const contracts = await Contract.findAll({
            where: { tenantId: user.id, status: 'active' },
            order: [['id', 'ASC']],
            include: [{ model: Room, as: 'room', include: { model: Building, as: 'building' } }]
          });

          if (contracts.length === 0) {
            await sendTelegramMessage(chatId, "⚠️ Bạn hiện chưa có hợp đồng thuê phòng nào hoạt động.");
            return res.status(200).send("OK");
          }

          const formatMoney = (amount) => Number(amount).toLocaleString('vi-VN');
          const formatDate = (dateStr) => {
            if (!dateStr) return 'N/A';
            const d = new Date(dateStr);
            return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
          };

          // Mỗi phòng đang thuê một khối thông tin
          const msg = contracts.map(contract => `📜 **THÔNG TIN HỢP ĐỒNG THUÊ**\n` +
            `----------------------------------\n` +
            `🏢 **Tòa nhà:** ${escMd(contract.room.building.name)}\n` +
            `🏠 **Phòng:** ${escMd(contract.room.roomNumber)}\n` +
            `📅 **Bắt đầu:** ${formatDate(contract.startDate)}\n` +
            `📅 **Kết thúc:** ${formatDate(contract.endDate)}\n` +
            `💰 **Đặt cọc:** ${formatMoney(contract.deposit)} VNĐ\n` +
            `💵 **Giá phòng:** ${formatMoney(contract.room.price)} VNĐ/tháng\n` +
            `⚡ **Đơn giá điện:** ${formatMoney(contract.electricityPrice)} VNĐ/kWh\n` +
            `💧 **Đơn giá nước:** ${formatMoney(contract.waterPrice)} VNĐ/m³`).join('\n\n');

          await sendTelegramMessage(chatId, msg);
        } 
        
        else if (callbackData === "tenant_landlord") {
          const contracts = await Contract.findAll({
            where: { tenantId: user.id, status: 'active' },
            order: [['id', 'ASC']],
            include: [{
              model: Room,
              as: 'room',
              include: {
                model: Building,
                as: 'building',
                include: {
                  model: User,
                  as: 'landlord',
                  attributes: ['name', 'phone', 'email']
                }
              }
            }]
          });

          // Các phòng có thể thuộc nhiều chủ nhà: gom phòng theo từng chủ nhà
          const byLandlord = new Map();
          for (const c of contracts) {
            const landlord = c.room?.building?.landlord;
            if (!landlord) continue;
            const key = `${landlord.name}|${landlord.phone}|${landlord.email}`;
            if (!byLandlord.has(key)) byLandlord.set(key, { landlord, rooms: [] });
            byLandlord.get(key).rooms.push(escMd(c.room.roomNumber));
          }

          if (byLandlord.size === 0) {
            await sendTelegramMessage(chatId, "⚠️ Không tìm thấy thông tin liên hệ của chủ nhà.");
            return res.status(200).send("OK");
          }

          const msg = [...byLandlord.values()].map(({ landlord, rooms }) => `📞 **LIÊN HỆ CHỦ NHÀ**\n` +
            `----------------------------------\n` +
            `🏠 **Phòng:** ${rooms.join(', ')}\n` +
            `👤 **Họ tên:** ${escMd(landlord.name)}\n` +
            `📞 **Số điện thoại:** ${escMd(landlord.phone || 'Chưa cập nhật')}\n` +
            `✉️ **Email:** ${escMd(landlord.email || 'Chưa cập nhật')}`).join('\n\n');

          await sendTelegramMessage(chatId, msg);
        } 
        
        else if (callbackData === "tenant_report_issue" || callbackData.startsWith("tenant_report_room_")) {
          const contracts = await Contract.findAll({
            where: { tenantId: user.id, status: 'active' },
            order: [['id', 'ASC']],
            include: [{ model: Room, as: 'room' }]
          });
          if (contracts.length === 0) {
            await sendTelegramMessage(chatId, "⚠️ Bạn hiện chưa có hợp đồng thuê phòng nào để gửi báo hỏng.");
            return res.status(200).send("OK");
          }

          // Thuê nhiều phòng: hỏi phòng nào bị sự cố trước khi nhận mô tả
          let contract = contracts.length === 1 ? contracts[0] : null;
          if (callbackData.startsWith("tenant_report_room_")) {
            const contractId = Number(callbackData.slice("tenant_report_room_".length));
            // Chỉ chấp nhận hợp đồng đang thuê của chính người dùng
            contract = contracts.find(c => c.id === contractId) || null;
          }
          if (!contract) {
            const roomMarkup = {
              inline_keyboard: [
                ...contracts.map(c => [{ text: `🏠 Phòng ${c.room?.roomNumber}`, callback_data: `tenant_report_room_${c.id}` }]),
                [{ text: "❌ Hủy bỏ", callback_data: "cancel_action" }]
              ]
            };
            await sendTelegramMessage(chatId, "🔧 Bạn muốn báo sự cố cho phòng nào?", roomMarkup);
            return res.status(200).send("OK");
          }

          // Thiết lập session trạng thái chờ nhập mô tả (tự hết hạn sau 10 phút)
          await setSession(chatId.toString(), {
            userId: user.id,
            roomId: contract.roomId,
            step: 'WAITING_FOR_ISSUE_DESC'
          });

          const cancelMarkup = {
            inline_keyboard: [[{ text: "❌ Hủy bỏ", callback_data: "cancel_action" }]]
          };

          await sendTelegramMessage(
            chatId, 
            `🔧 **BÁO CÁO SỰ CỐ / HỎNG HÓC** (Phòng ${escMd(contract.room?.roomNumber)})\n\nVui lòng nhập nội dung mô tả sự cố (Ví dụ: hỏng vòi nước phòng tắm, bóng đèn cháy...):`,
            cancelMarkup
          );
        }

        // --- KHÁCH THUÊ CHỌN GỬI ẢNH ĐỒNG HỒ ĐIỆN / NƯỚC ---
        else if (callbackData.startsWith("tenant_meter_electricity_") || callbackData.startsWith("tenant_meter_water_")) {
          const isElec = callbackData.startsWith("tenant_meter_electricity_");
          const meterType = isElec ? "electricity" : "water";
          const prefix = isElec ? "tenant_meter_electricity_" : "tenant_meter_water_";
          const rest = callbackData.slice(prefix.length);
          const [roomIdStr, period] = rest.split("_");
          const roomId = Number(roomIdStr);

          const contract = await Contract.findOne({
            where: { tenantId: user.id, roomId, status: 'active' },
            include: [{ model: Room, as: 'room' }]
          });
          if (!contract) {
            await sendTelegramMessage(chatId, "⚠️ Bạn không có hợp đồng đang hiệu lực cho phòng này.");
            return res.status(200).send("OK");
          }

          await setSession(chatId.toString(), {
            userId: user.id,
            roomId,
            meterType,
            period: period || meterService.resolvePeriod(),
            step: 'WAITING_METER_PHOTO'
          });

          const label = isElec ? 'điện' : 'nước';
          await sendTelegramMessage(
            chatId,
            `📸 Vui lòng gửi **ảnh đồng hồ ${label}** rõ số cho Phòng **${escMd(contract.room?.roomNumber || roomId)}** (kỳ ${period}):`,
            { inline_keyboard: [[{ text: "❌ Hủy bỏ", callback_data: "cancel_action" }]] }
          );
        }

        // --- XÁC NHẬN LƯU CHỈ SỐ AI OCR ĐỌC ĐƯỢC ---
        else if (callbackData.startsWith("tenant_meter_confirm_")) {
          const rest = callbackData.slice("tenant_meter_confirm_".length);
          const [roomIdStr, meterType, period, valueStr] = rest.split("_");
          await deleteSession(chatId.toString());
          await saveTenantMeterReadingAndAutoInvoice({
            chatId,
            user,
            roomId: Number(roomIdStr),
            meterType,
            period,
            value: Number(valueStr)
          });
        }

        // --- KHÁCH CHỌN NHẬP TAY CHỈ SỐ ---
        else if (callbackData.startsWith("tenant_meter_manual_")) {
          const rest = callbackData.slice("tenant_meter_manual_".length);
          const [roomIdStr, meterType, period] = rest.split("_");
          await setSession(chatId.toString(), {
            userId: user.id,
            roomId: Number(roomIdStr),
            meterType,
            period,
            step: 'WAITING_METER_MANUAL'
          });
          const label = meterType === 'electricity' ? 'điện' : 'nước';
          await sendTelegramMessage(
            chatId,
            `✏️ Vui lòng nhập chỉ số **${label}** bằng số nguyên (VD: 1250):`,
            { inline_keyboard: [[{ text: "❌ Hủy bỏ", callback_data: "cancel_action" }]] }
          );
        }

        // --- KHÁCH CHỌN MỨC ĐỘ SỰ CỐ ---
        else if (callbackData.startsWith("tenant_issue_severity_")) {
          const severity = callbackData.slice("tenant_issue_severity_".length);
          const session = await getSession(chatId.toString());
          if (!session || session.step !== 'WAITING_FOR_ISSUE_SEVERITY' || !['low', 'medium', 'high'].includes(severity)) {
            await sendTelegramMessage(chatId, "⚠️ Phiên báo sự cố đã hết hạn. Vui lòng bấm **Báo hỏng thiết bị** để bắt đầu lại.");
            return res.status(200).send("OK");
          }
          await setSession(chatId.toString(), {
            ...session,
            severity,
            images: [],
            step: 'WAITING_FOR_ISSUE_PHOTO'
          });
          await sendTelegramMessage(
            chatId,
            `⚠️ Mức độ: **${SEVERITY_LABELS[severity]}**\n\n📸 Bạn có muốn gửi **ảnh chụp sự cố** không? (Tối đa 3 ảnh)\nHãy gửi ảnh trực tiếp tại đây hoặc bấm nút bên dưới để gửi báo cáo ngay:`,
            {
              inline_keyboard: [[
                { text: "✅ Gửi ngay", callback_data: "tenant_issue_submit" },
                { text: "❌ Hủy bỏ", callback_data: "cancel_action" }
              ]]
            }
          );
        }

        // --- KHÁCH HOÀN TẤT GỬI BÁO CÁO SỰ CỐ ---
        else if (callbackData === "tenant_issue_submit") {
          const session = await getSession(chatId.toString());
          if (!session || session.step !== 'WAITING_FOR_ISSUE_PHOTO') {
            await sendTelegramMessage(chatId, "⚠️ Phiên báo sự cố đã hết hạn. Vui lòng bấm **Báo hỏng thiết bị** để bắt đầu lại.");
            return res.status(200).send("OK");
          }
          await deleteSession(chatId.toString());
          await submitTenantIssueReport({
            chatId,
            userId: session.userId,
            roomId: session.roomId,
            description: session.description,
            severity: session.severity || 'medium',
            images: Array.isArray(session.images) ? session.images : []
          });
        }

        // --- KHÁCH BÁO ĐÃ CHUYỂN KHOẢN / CHỌN TIỀN MẶT ---
        else if (callbackData.startsWith("tenant_paid_bank_") || callbackData.startsWith("tenant_paid_cash_")) {
          const isBank = callbackData.startsWith("tenant_paid_bank_");
          const invoiceId = Number(callbackData.slice(isBank ? "tenant_paid_bank_".length : "tenant_paid_cash_".length));
          const method = isBank ? 'bank_transfer' : 'cash';
          const methodLabel = isBank ? 'Chuyển khoản' : 'Tiền mặt';

          const invoice = await Invoice.findByPk(invoiceId, {
            include: [
              { model: Contract, as: 'contract', include: [{ model: User, as: 'tenant' }] },
              { model: Room, as: 'roomDetails', include: [{ model: Building, as: 'building', include: [{ model: User, as: 'landlord' }] }] }
            ]
          });

          if (!invoice || invoice.contract?.tenantId !== user.id) {
            await sendTelegramMessage(chatId, "⚠️ Không tìm thấy hóa đơn hợp lệ của bạn.");
            return res.status(200).send("OK");
          }
          if (invoice.isPaid) {
            await sendTelegramMessage(chatId, "✅ Hóa đơn này đã được xác nhận thanh toán trước đó.");
            return res.status(200).send("OK");
          }

          await sendTelegramMessage(chatId, `⏳ Đã gửi thông báo thanh toán (**${methodLabel}**) đến chủ trọ. Vui lòng chờ chủ trọ kiểm tra và xác nhận!`);

          const landlordChatId = invoice.roomDetails?.building?.landlord?.telegramChatId;
          if (landlordChatId) {
            const roomNum = invoice.roomDetails?.roomNumber || '';
            const tenantName = invoice.contract?.tenant?.name || user.name || 'Khách thuê';
            const totalStr = Number(invoice.totalAmount || 0).toLocaleString('vi-VN');
            const landlordMsg =
              `💰 **KHÁCH BÁO THANH TOÁN HÓA ĐƠN**\n` +
              `----------------------------------\n` +
              `🏠 **Phòng:** ${escMd(roomNum)}\n` +
              `👤 **Khách thuê:** ${escMd(tenantName)}\n` +
              `📅 **Kỳ:** ${invoice.month}/${invoice.year}\n` +
              `💵 **Số tiền:** ${totalStr} VNĐ\n` +
              `💳 **Hình thức:** ${methodLabel}\n\n` +
              `Vui lòng kiểm tra và xác nhận trạng thái hóa đơn:`;

            await sendTelegramMessage(landlordChatId, landlordMsg, {
              inline_keyboard: [[
                { text: "✅ Đã nhận tiền", callback_data: `landlord_invoice_confirm_${invoice.id}_${method}` },
                { text: "❌ Chưa nhận", callback_data: `landlord_invoice_reject_${invoice.id}` }
              ]]
            });
          }
        }
      }

      // --- XỬ LÝ HÀNH ĐỘNG CỦA CHỦ NHÀ ---
      if (roleName === "landlord") {
        if (callbackData === "landlord_revenue") {
          const now = new Date();
          const currentMonth = now.getMonth() + 1;
          const currentYear = now.getFullYear();

          // T2.11: dùng chung cách tính với dashboard để hai nơi ra cùng một con số
          const { stats } = await invoiceService.getRevenueStats(user.id, { month: currentMonth, year: currentYear });

          const formatMoney = (amount) => Number(amount).toLocaleString('vi-VN');

          const msg = `📊 **DOANH THU THÁNG ${currentMonth}/${currentYear}**\n` +
            `----------------------------------\n` +
            `💰 **Tổng phải thu:** ${formatMoney(stats.totalExpected)} VNĐ\n` +
            `✅ **Đã thu:** ${formatMoney(stats.cashCollected)} VNĐ\n` +
            (stats.depositOffset > 0 ? `🔁 **Cấn trừ cọc:** ${formatMoney(stats.depositOffset)} VNĐ\n` : '') +
            `❌ **Chưa thu:** ${formatMoney(stats.unpaidAmount)} VNĐ\n` +
            `🏠 **Phòng chưa đóng tiền:** ${stats.unpaidRooms} phòng`;

          await sendTelegramMessage(chatId, msg);
        } 
        
        else if (callbackData === "landlord_rooms") {
          const rooms = await Room.findAll({
            include: [{
              model: Building,
              as: "building",
              where: { landlordId: user.id },
              required: true
            }]
          });

          const totalRooms = rooms.length;
          const emptyRooms = rooms.filter(r => r.status === 'empty').length;
          const occupiedRooms = rooms.filter(r => r.status === 'occupied').length;
          const maintRooms = rooms.filter(r => r.status === 'maintenance').length;

          const msg = `🏢 **THỐNG KÊ PHÒNG TRỐNG**\n` +
            `----------------------------------\n` +
            `🔑 **Tổng phòng quản lý:** ${totalRooms} phòng\n` +
            `🟢 **Đang trống:** ${emptyRooms} phòng\n` +
            `🔴 **Đang cho thuê:** ${occupiedRooms} phòng\n` +
            `🛠️ **Đang bảo trì:** ${maintRooms} phòng`;

          await sendTelegramMessage(chatId, msg);
        }

        else if (callbackData === "landlord_pending_issues") {
          const issues = await SupportRequest.findAll({
            where: { status: { [Op.in]: ['pending', 'in_progress'] } },
            include: [{
              model: Room,
              as: 'room',
              required: true,
              include: [{
                model: Building,
                as: 'building',
                where: { landlordId: user.id },
                required: true
              }]
            }],
            order: [['createdAt', 'DESC']],
            limit: 10
          });

          if (issues.length === 0) {
            await sendTelegramMessage(chatId, "✅ Hiện không có yêu cầu sự cố nào đang chờ xử lý.");
          } else {
            const lines = issues.map((item, idx) =>
              `${idx + 1}. Phòng **${escMd(item.room?.roomNumber || '')}** (${item.status === 'pending' ? '⏳ Chờ xử lý' : '🛠️ Đang sửa'}): ${escMd(item.description)}`
            );
            await sendTelegramMessage(chatId, `🔧 **SỰ CỐ CHỜ XỬ LÝ (${issues.length})**\n----------------------------------\n${lines.join('\n')}`);
          }
        }

        else if (callbackData === "landlord_notify_meter") {
          const result = await meterService.notifyTenantsMeterReading(user.id);
          await sendTelegramMessage(
            chatId,
            `📸 **ĐÃ GỬI NHẮC CHỐT SỐ KỲ ${result.period}**\n` +
            `- Đã gửi Telegram: **${result.sentCount}** phòng\n` +
            `- Chưa liên kết Telegram: **${result.skippedCount}** phòng`
          );
        }
      }

      // --- CHỦ NHÀ XÁC NHẬN / TỪ CHỐI THANH TOÁN HÓA ĐƠN ---
      if (callbackData.startsWith("landlord_invoice_confirm_") || callbackData.startsWith("landlord_invoice_reject_")) {
        if (roleName !== "landlord") {
          await sendTelegramMessage(chatId, "⚠️ Bạn không có quyền xác nhận thanh toán hóa đơn.");
          return res.status(200).send("OK");
        }
        const isConfirm = callbackData.startsWith("landlord_invoice_confirm_");
        const rest = callbackData.slice(isConfirm ? "landlord_invoice_confirm_".length : "landlord_invoice_reject_".length);
        const firstSep = rest.indexOf("_");
        const invoiceId = Number(firstSep === -1 ? rest : rest.slice(0, firstSep));
        const paymentMethod = firstSep === -1 ? 'cash' : rest.slice(firstSep + 1);

        const invoice = await Invoice.findByPk(invoiceId, {
          include: [
            { model: Contract, as: 'contract', include: [{ model: User, as: 'tenant' }] },
            { model: Room, as: 'roomDetails', include: [{ model: Building, as: 'building' }] }
          ]
        });

        if (!invoice || invoice.roomDetails?.building?.landlordId !== user.id) {
          await sendTelegramMessage(chatId, "❌ Hóa đơn không tồn tại hoặc không thuộc quyền quản lý của bạn.");
          return res.status(200).send("OK");
        }

        const tenantChatId = invoice.contract?.tenant?.telegramChatId;
        const roomNum = invoice.roomDetails?.roomNumber || '';

        if (isConfirm) {
          try {
            await invoiceService.updatePaymentStatus(invoiceId, { isPaid: true, paymentMethod }, user.id);
          } catch (err) {
            await sendTelegramMessage(chatId, `❌ ${err.statusCode ? err.message : 'Không thể xác nhận thanh toán.'}`);
            return res.status(200).send("OK");
          }
          await sendTelegramMessage(chatId, `✅ Đã xác nhận hóa đơn tháng ${invoice.month}/${invoice.year} phòng **${escMd(roomNum)}** đã thanh toán.`);
          if (tenantChatId) {
            await sendTelegramMessage(tenantChatId, `🎉 Hóa đơn tháng ${invoice.month}/${invoice.year} (Phòng ${escMd(roomNum)}) của bạn đã được chủ trọ xác nhận thanh toán thành công!`);
          }
        } else {
          await sendTelegramMessage(chatId, `ℹ️ Đã ghi nhận chưa nhận được tiền cho hóa đơn tháng ${invoice.month}/${invoice.year} phòng **${escMd(roomNum)}**.`);
          if (tenantChatId) {
            await sendTelegramMessage(tenantChatId, `⚠️ Chủ trọ thông báo chưa nhận được thanh toán cho hóa đơn tháng ${invoice.month}/${invoice.year} (Phòng ${escMd(roomNum)}). Vui lòng kiểm tra lại hoặc liên hệ chủ trọ.`);
          }
        }
        return res.status(200).send("OK");
      }

      // --- XỬ LÝ HÀNH ĐỘNG CỦA QUẢN TRỊ VIÊN ---
      if (roleName === "admin") {
        if (callbackData === "admin_stats") {
          const [totalUsers, totalBuildings, totalRooms, pendingUpgrades] = await Promise.all([
            User.count(),
            Building.count(),
            Room.count(),
            PlanUpgradeRequest.count({ where: { status: 'pending' } })
          ]);
          const msg = `📊 **THỐNG KÊ HỆ THỐNG**\n` +
            `----------------------------------\n` +
            `👥 **Tổng người dùng:** ${totalUsers}\n` +
            `🏢 **Tổng tòa nhà:** ${totalBuildings}\n` +
            `🚪 **Tổng phòng:** ${totalRooms}\n` +
            `⬆️ **Yêu cầu nâng cấp chờ:** ${pendingUpgrades}`;
          await sendTelegramMessage(chatId, msg);
        } else if (callbackData === "admin_upgrades") {
          const reqs = await PlanUpgradeRequest.findAll({
            order: [['createdAt', 'DESC']],
            limit: 5
          });
          if (reqs.length === 0) {
            await sendTelegramMessage(chatId, "ℹ️ Chưa có yêu cầu nâng cấp gói nào.");
          } else {
            const lines = reqs.map((r, idx) =>
              `${idx + 1}. Gói **${escMd(r.planName)}** - ${Number(r.amount || 0).toLocaleString('vi-VN')}đ (${escMd(r.status || 'pending')})`
            );
            await sendTelegramMessage(chatId, `⬆️ **YÊU CẦU NÂNG CẤP GÓI**\n----------------------------------\n${lines.join('\n')}`);
          }
        } else if (callbackData === "admin_sepay") {
          const events = await SePayEvent.findAll({
            order: [['createdAt', 'DESC']],
            limit: 5
          });
          if (events.length === 0) {
            await sendTelegramMessage(chatId, "ℹ️ Chưa có nhật ký giao dịch SePay nào.");
          } else {
            const lines = events.map((e, idx) =>
              `${idx + 1}. [${escMd(e.resultType || 'UNKNOWN')}] ${Number(e.transferAmount || 0).toLocaleString('vi-VN')}đ - **${escMd(e.status)}**`
            );
            await sendTelegramMessage(chatId, `💳 **NHẬT KÝ SEPAY GẦN NHẤT**\n----------------------------------\n${lines.join('\n')}`);
          }
        } else if (callbackData === "admin_tickets") {
          const tickets = await LandlordTicket.findAll({
            where: { status: 'pending' },
            order: [['createdAt', 'DESC']],
            limit: 5
          });
          if (tickets.length === 0) {
            await sendTelegramMessage(chatId, "✅ Không có ticket kháng nghị nào đang chờ xử lý.");
          } else {
            const lines = tickets.map((t, idx) =>
              `${idx + 1}. **${escMd(t.title)}** (${escMd(t.email)})`
            );
            await sendTelegramMessage(chatId, `🎫 **TICKET KHÁNG NGHỊ CHỜ XỬ LÝ**\n----------------------------------\n${lines.join('\n')}`);
          }
        }
      }

      // --- CHỦ NHÀ ĐỔI TRẠNG THÁI SỰ CỐ ---
      if (callbackData.startsWith("landlord_status_")) {
        // Khối này nằm ngoài nhánh roleName === "landlord" nên phải tự kiểm tra vai trò,
        // nếu không khách thuê cũng bấm được callback_data này.
        if (roleName !== "landlord") {
          await sendTelegramMessage(chatId, "⚠️ Bạn không có quyền cập nhật trạng thái sự cố.");
          return res.status(200).send("OK");
        }

        const parts = callbackData.split("_");
        const statusType = parts[2]; // repairing | resolved
        const requestId = parts[3];

        const request = await SupportRequest.findByPk(requestId, {
          include: [
            { model: User, as: 'tenant' },
            { model: Room, as: 'room', include: { model: Building, as: 'building' } }
          ]
        });

        // Chỉ chủ nhà sở hữu phòng xảy ra sự cố mới được đổi trạng thái.
        // Trước đây chỉ kiểm tra tồn tại, nên bất kỳ ai đã liên kết Telegram
        // cũng đổi được trạng thái sự cố của phòng thuộc chủ nhà khác.
        if (!request || request.room?.building?.landlordId !== user.id) {
          await sendTelegramMessage(chatId, "❌ Sự cố này không tồn tại hoặc không thuộc quyền quản lý của bạn.");
          return res.status(200).send("OK");
        }

        let dbStatus = null;
        let statusText = '';
        if (statusType === 'repairing') {
          dbStatus = 'in_progress';
          statusText = '🛠️ Đang sửa';
        } else if (statusType === 'resolved') {
          dbStatus = 'resolved';
          statusText = '✅ Đã hoàn thành';
        }

        if (!dbStatus) {
          await sendTelegramMessage(chatId, "⚠️ Trạng thái không hợp lệ.");
          return res.status(200).send("OK");
        }

        // Bấm lại nút cùng trạng thái: không đổi gì, không nhắn lại khách
        if (request.status === dbStatus) {
          if (statusType === 'repairing') {
            await editTelegramReplyMarkup(chatId, messageId, {
              inline_keyboard: [[{ text: "✅ Đã xong", callback_data: `landlord_status_resolved_${requestId}` }]]
            });
          } else {
            await editTelegramReplyMarkup(chatId, messageId);
          }
          await sendTelegramMessage(chatId, `ℹ️ Sự cố của phòng ${escMd(request.room.roomNumber)} đã ở trạng thái **${statusText}**.`);
          return res.status(200).send("OK");
        }

        // Đi qua service: kiểm tra quyền chủ nhà, luật chuyển trạng thái và tạo thông báo web + Telegram cho khách
        let updateResult;
        try {
          updateResult = await supportService.updateRequestStatus(user.id, requestId, { status: dbStatus });
        } catch (err) {
          await sendTelegramMessage(chatId, `❌ ${err.statusCode ? err.message : 'Không thể cập nhật trạng thái sự cố.'}`);
          return res.status(200).send("OK");
        }

        // Cập nhật nút trên tin nhắn: Đang sửa -> giữ nút Đã xong; Đã xong -> ẩn hết
        if (statusType === 'repairing') {
          await editTelegramReplyMarkup(chatId, messageId, {
            inline_keyboard: [[{ text: "✅ Đã xong", callback_data: `landlord_status_resolved_${requestId}` }]]
          });
        } else {
          await editTelegramReplyMarkup(chatId, messageId);
        }

        // Phản hồi chủ nhà
        await sendTelegramMessage(chatId, `✅ Đã chuyển trạng thái sự cố của phòng ${escMd(request.room.roomNumber)} thành: **${statusText}**.`);

        // Thông báo cho khách thuê nếu supportService chưa gửi (VD khi unit test stub updateRequestStatus)
        if (!updateResult?.telegramNotified && request.tenant && request.tenant.telegramChatId) {
          const tenantMsg = `🔔 **Cập nhật trạng thái sự cố!**\n🔧 Yêu cầu báo hỏng ("${escMd(request.description)}") của bạn đã được chuyển sang trạng thái: **${statusText}**.`;
          await sendTelegramMessage(request.tenant.telegramChatId, tenantMsg);
        }
      }
      return res.status(200).send("OK");
    }

    // 2. XỬ LÝ ẢNH DO NGƯỜI THUÊ GỬI LÊN (PHOTO: ĐỒNG HỒ ĐIỆN/NƯỚC HOẶC SỰ CỐ)
    if (message && Array.isArray(message.photo) && message.photo.length > 0) {
      const chatId = message.chat.id;
      const session = await getSession(chatId.toString());
      if (!session || !['WAITING_METER_PHOTO', 'WAITING_FOR_ISSUE_PHOTO'].includes(session.step)) {
        await sendTelegramMessage(chatId, "ℹ️ Vui lòng bấm nút **Gửi ảnh đồng hồ điện/nước** hoặc **Báo hỏng thiết bị** trước khi gửi ảnh.");
        return res.status(200).send("OK");
      }

      const user = await User.findOne({
        where: { telegramChatId: chatId.toString() },
        include: { model: Role, as: 'roleData' }
      });
      if (!user) {
        await sendTelegramMessage(chatId, "⚠️ Tài khoản Telegram của bạn chưa được liên kết.");
        return res.status(200).send("OK");
      }

      if (session.step === 'WAITING_FOR_ISSUE_PHOTO') {
        try {
          const buffer = await downloadTelegramPhotoBuffer(message.photo);
          const imagePath = await saveTelegramSupportImage(buffer);
          const images = [...(Array.isArray(session.images) ? session.images : []), imagePath].slice(0, 3);
          if (images.length >= 3) {
            await deleteSession(chatId.toString());
            await submitTenantIssueReport({
              chatId,
              userId: session.userId,
              roomId: session.roomId,
              description: session.description,
              severity: session.severity || 'medium',
              images
            });
          } else {
            await setSession(chatId.toString(), { ...session, images });
            await sendTelegramMessage(
              chatId,
              `✅ Đã đính kèm **${images.length}/3 ảnh**. Bạn có thể gửi thêm ảnh hoặc bấm nút bên dưới để gửi báo cáo:`,
              {
                inline_keyboard: [[
                  { text: `✅ Gửi (${images.length} ảnh)`, callback_data: "tenant_issue_submit" },
                  { text: "❌ Hủy bỏ", callback_data: "cancel_action" }
                ]]
              }
            );
          }
        } catch (err) {
          console.error('[telegramController] Lỗi lưu ảnh sự cố Telegram:', err.message);
          await sendTelegramMessage(
            chatId,
            "❌ Không thể tải ảnh sự cố lúc này. Bạn có thể gửi lại ảnh hoặc bấm **Gửi báo cáo ngay**:",
            {
              inline_keyboard: [[
                { text: "✅ Gửi ngay", callback_data: "tenant_issue_submit" },
                { text: "❌ Hủy bỏ", callback_data: "cancel_action" }
              ]]
            }
          );
        }
        return res.status(200).send("OK");
      }

      try {
        const buffer = await downloadTelegramPhotoBuffer(message.photo);
        const ocr = await aiService.readMeterFromImage(buffer, 'image/jpeg');
        const detectedValue = ocr?.readingValue ?? ocr?.value;

        if (detectedValue == null || Number.isNaN(Number(detectedValue))) {
          await sendTelegramMessage(
            chatId,
            "⚠️ AI chưa đọc rõ số trên ảnh. Bạn có thể gửi lại ảnh rõ hơn hoặc bấm nút bên dưới để nhập tay:",
            { inline_keyboard: [[{ text: "✏️ Nhập tay", callback_data: `tenant_meter_manual_${session.roomId}_${session.meterType}_${session.period}` }]] }
          );
          return res.status(200).send("OK");
        }

        const label = session.meterType === 'electricity' ? 'điện' : 'nước';
        const unit = session.meterType === 'electricity' ? 'kWh' : 'm³';
        await sendTelegramMessage(
          chatId,
          `🤖 AI đọc được chỉ số **${label}**: **${detectedValue} ${unit}**.\nVui lòng xác nhận để lưu cho kỳ **${session.period}**:`,
          {
            inline_keyboard: [[
              { text: "✅ Lưu số này", callback_data: `tenant_meter_confirm_${session.roomId}_${session.meterType}_${session.period}_${Math.round(Number(detectedValue))}` },
              { text: "✏️ Nhập tay", callback_data: `tenant_meter_manual_${session.roomId}_${session.meterType}_${session.period}` }
            ]]
          }
        );
      } catch (err) {
        console.error('[telegramController] Lỗi OCR ảnh Telegram:', err.message);
        await sendTelegramMessage(
          chatId,
          "❌ Không thể đọc ảnh đồng hồ lúc này. Vui lòng thử gửi lại ảnh hoặc nhập bằng tay:",
          { inline_keyboard: [[{ text: "✏️ Nhập lại bằng tay", callback_data: `tenant_meter_manual_${session.roomId}_${session.meterType}_${session.period}` }]] }
        );
      }
      return res.status(200).send("OK");
    }

    // 3. XỬ LÝ TIN NHẮN VĂN BẢN ĐẾN (MESSAGE)
    if (message && message.text) {
      const chatId = message.chat.id;
      const text = message.text.trim();

      // --- HÀNH ĐỘNG KẾT NỐI MỚI /START ---
      if (text.startsWith("/start")) {
        const linkToken = text.split(" ")[1];

        if (linkToken) {
          // Tra theo token ngắn hạn (15 phút, dùng một lần) thay vì user.id.
          // Trước đây tham số là user.id nên ai đoán được id cũng gán được chat
          // Telegram của mình vào tài khoản đó. Token sinh ở authService.generateTelegramLink.
          const user = await User.findOne({
            where: {
              telegramLinkToken: linkToken,
              telegramLinkTokenExpiresAt: { [Op.gt]: new Date() }
            },
            include: { model: Role, as: 'roleData' }
          });

          if (user) {
            if (typeof User.update === 'function') {
              await User.update(
                { telegramChatId: null },
                { where: { telegramChatId: String(chatId), id: { [Op.ne]: user.id } } }
              );
            }
            user.telegramChatId = chatId.toString();
            // Token dùng một lần: xoá ngay để không thể liên kết lại lần nữa
            user.telegramLinkToken = null;
            user.telegramLinkTokenExpiresAt = null;
            await user.save();

            let responseText = "✅ Kết nối thành công! Bạn đã liên kết với hệ thống quản lý phòng trọ.";
            const roleName = user.roleData ? user.roleData.name : null;

            if (roleName === "landlord") {
              responseText = "✅ Kết nối thành công! Bạn đã liên kết tài khoản Chủ nhà thành công. Bạn sẽ nhận được các thông báo báo hỏng và báo cáo quản lý tại đây.";
            } else if (roleName === "tenant") {
              responseText = "✅ Kết nối thành công! Bạn đã liên kết tài khoản Khách thuê thành công. Bạn sẽ nhận được hóa đơn và thông báo tại đây.";
            } else if (roleName === "admin") {
              responseText = "✅ Kết nối thành công! Bạn đã liên kết tài khoản Quản trị viên thành công.";
            }

            const guideText = `${responseText}\n\n${getRoleGuideText(roleName)}`;
            const menuMarkup = getMenuMarkup(roleName);
            await sendTelegramMessage(chatId, guideText, menuMarkup);
            await syncChatCommands(chatId, roleName);
          } else {
            await sendTelegramMessage(chatId, "❌ Liên kết không hợp lệ hoặc đã hết hạn. Vui lòng vào website và bấm 'Kết nối Telegram' để lấy liên kết mới.");
          }
        } else {
          // Lệnh /start thông thường không tham số
          const user = await User.findOne({
            where: { telegramChatId: chatId.toString() },
            include: { model: Role, as: 'roleData' }
          });

          if (user) {
            const roleName = user.roleData ? user.roleData.name : null;
            const menuMarkup = getMenuMarkup(roleName);
            await sendTelegramMessage(
              chatId,
              `👋 Xin chào ${escMd(user.name)}!\n\n${getRoleGuideText(roleName)}`,
              menuMarkup
            );
            await syncChatCommands(chatId, roleName);
          } else {
            await sendTelegramMessage(chatId, "👋 Xin chào! Vui lòng truy cập website và nhấn nút **Kết nối Telegram** để kích hoạt các chức năng.");
          }
        }
        return res.status(200).send("OK");
      }

      // --- LỆNH HỘP MENU /MENU & MỤC LỤC /HELP ---
      if (text === "/menu" || text === "/help") {
        const user = await User.findOne({
          where: { telegramChatId: chatId.toString() },
          include: { model: Role, as: 'roleData' }
        });

        if (user) {
          const roleName = user.roleData ? user.roleData.name : null;
          const menuMarkup = getMenuMarkup(roleName);
          const body = text === "/help"
            ? getRoleGuideText(roleName)
            : `📱 **Bảng Menu Chức năng (${roleName === 'landlord' ? 'Chủ nhà' : roleName === 'tenant' ? 'Khách thuê' : 'Quản trị viên'}):**`;
          await sendTelegramMessage(chatId, body, menuMarkup);
        } else {
          await sendTelegramMessage(chatId, "⚠️ Bạn chưa kết nối tài khoản. Vui lòng liên kết từ trang cá nhân trên web trước.");
        }
        return res.status(200).send("OK");
      }

      // --- ÁNH XẠ LỆNH SLASH THEO TỪNG VAI TRÒ ---
      const SLASH_COMMAND_MAP = {
        "/doanhthu": { role: "landlord", callbackData: "landlord_revenue" },
        "/phongtrong": { role: "landlord", callbackData: "landlord_rooms" },
        "/suco": { role: "landlord", callbackData: "landlord_pending_issues" },
        "/nhacchotso": { role: "landlord", callbackData: "landlord_notify_meter" },
        "/hoadon": { role: "tenant", callbackData: "tenant_invoice" },
        "/hopdong": { role: "tenant", callbackData: "tenant_contract" },
        "/baohong": { role: "tenant", callbackData: "tenant_report_issue" },
        "/chunha": { role: "tenant", callbackData: "tenant_landlord" },
        "/thongke": { role: "admin", callbackData: "admin_stats" },
        "/nangcap": { role: "admin", callbackData: "admin_upgrades" },
        "/sepay": { role: "admin", callbackData: "admin_sepay" },
        "/khieunai": { role: "admin", callbackData: "admin_tickets" }
      };

      const matchedCmd = SLASH_COMMAND_MAP[text.split(" ")[0].toLowerCase()];
      if (matchedCmd) {
        const user = await User.findOne({
          where: { telegramChatId: chatId.toString() },
          include: { model: Role, as: 'roleData' }
        });
        if (!user) {
          await sendTelegramMessage(chatId, "⚠️ Bạn chưa kết nối tài khoản. Vui lòng liên kết từ trang cá nhân trên web trước.");
          return res.status(200).send("OK");
        }
        const roleName = user.roleData ? user.roleData.name : null;
        if (roleName !== matchedCmd.role) {
          await sendTelegramMessage(chatId, "⚠️ Bạn không có quyền sử dụng lệnh này. Gõ /help để xem danh sách lệnh của bạn.");
          return res.status(200).send("OK");
        }
        // Chuyển tiếp sang nhánh callback_query để dùng chung 1 luồng xử lý
        req.body = { callback_query: { message: { chat: { id: chatId } }, data: matchedCmd.callbackData } };
        return exports.handleWebhook(req, res);
      }

      // --- XỬ LÝ NHẬP MÔ TẢ CHO TIẾN TRÌNH BÁO HỎNG ---
      const session = await getSession(chatId.toString());
      if (session) {
        if (session.step === 'WAITING_METER_MANUAL') {
          const parsedVal = Number(text.replace(/[^0-9.]/g, ''));
          if (!Number.isInteger(parsedVal) || parsedVal < 0) {
            await sendTelegramMessage(chatId, "⚠️ Vui lòng nhập một số nguyên hợp lệ (VD: 1250).");
            return res.status(200).send("OK");
          }
          const user = await User.findOne({
            where: { telegramChatId: chatId.toString() },
            include: { model: Role, as: 'roleData' }
          });
          if (user) {
            await saveTenantMeterReadingAndAutoInvoice({
              chatId,
              user,
              roomId: session.roomId,
              meterType: session.meterType,
              period: session.period,
              value: parsedVal
            });
          } else {
            await deleteSession(chatId.toString());
          }
          return res.status(200).send("OK");
        }
        if (session.step === 'WAITING_FOR_ISSUE_DESC') {
          await setSession(chatId.toString(), {
            ...session,
            description: text,
            step: 'WAITING_FOR_ISSUE_SEVERITY'
          });
          await sendTelegramMessage(
            chatId,
            `🔧 Nội dung: *"${escMd(text)}"*\n\nVui lòng chọn **mức độ sự cố**:`,
            {
              inline_keyboard: [
                [
                  { text: "🟢 Thấp", callback_data: "tenant_issue_severity_low" },
                  { text: "🟡 Trung bình", callback_data: "tenant_issue_severity_medium" },
                  { text: "🔴 Cao", callback_data: "tenant_issue_severity_high" }
                ],
                [{ text: "❌ Hủy bỏ", callback_data: "cancel_action" }]
              ]
            }
          );
          return res.status(200).send("OK");
        }
        return res.status(200).send("OK");
      }

      // Các trường hợp khác
      await sendTelegramMessage(chatId, "👋 Vui lòng gõ lệnh `/menu` để mở bảng nút bấm hoặc `/help` để xem mục lục lệnh.");
    }

    res.status(200).send("OK");
  } catch (err) {
    console.error("Lỗi Webhook Telegram:", err);
    res.status(200).send("OK");
  }
};

exports.setSession = setSession;
exports.getSession = getSession;
exports.deleteSession = deleteSession;
exports.sendTelegramMessage = sendTelegramMessage;
exports.sendTelegramPhoto = sendTelegramPhoto;

// Lưu chỉ số điện/nước cho phòng; nếu đã đủ cả 2 loại cho kỳ hiện tại thì tự xuất hóa đơn & gửi QR
const saveTenantMeterReadingAndAutoInvoice = async ({ chatId, user, roomId, meterType, period, value }) => {
  const contract = await Contract.findOne({
    where: { tenantId: user.id, roomId, status: 'active' },
    include: [{ model: Room, as: 'room', include: [{ model: Building, as: 'building' }] }]
  });
  if (!contract || !contract.room?.building) {
    await sendTelegramMessage(chatId, "⚠️ Không tìm thấy hợp đồng đang hiệu lực cho phòng này.");
    return;
  }

  const landlordId = contract.room.building.landlordId;
  const payload = {
    roomId,
    period,
    ...(meterType === 'electricity' ? { electricityValue: value } : { waterValue: value })
  };

  try {
    await meterService.updateRoomReadings(landlordId, payload);
  } catch (err) {
    await sendTelegramMessage(
      chatId,
      `❌ ${err.statusCode ? err.message : 'Không thể lưu chỉ số đồng hồ.'}\nVui lòng nhập lại chỉ số hợp lệ hoặc bấm Hủy bỏ:`,
      { inline_keyboard: [[{ text: "❌ Hủy bỏ", callback_data: "cancel_action" }]] }
    );
    return;
  }

  await deleteSession(chatId.toString());

  const label = meterType === 'electricity' ? 'điện' : 'nước';
  const unit = meterType === 'electricity' ? 'kWh' : 'm³';
  await sendTelegramMessage(chatId, `✅ Đã cập nhật chỉ số ${label} phòng **${escMd(contract.room.roomNumber)}** kỳ **${period}**: **${value} ${unit}**.`);

  // Kiểm tra xem đã đủ cả 2 chỉ số điện & nước chưa
  const readings = await MeterReading.findAll({ where: { roomId, period } });
  const hasElec = readings.some(r => r.type === 'electricity');
  const hasWater = readings.some(r => r.type === 'water');

  if (!hasElec || !hasWater) {
    const missingType = !hasElec ? 'electricity' : 'water';
    const missingLabel = !hasElec ? 'điện' : 'nước';
    await setSession(chatId.toString(), {
      userId: user.id,
      roomId,
      meterType: missingType,
      period,
      step: 'WAITING_METER_PHOTO'
    });
    await sendTelegramMessage(
      chatId,
      `📌 Phòng **${escMd(contract.room.roomNumber)}** vẫn còn thiếu chỉ số **${missingLabel}** kỳ **${period}**.\n` +
      `📸 Vui lòng gửi tiếp **ảnh đồng hồ ${missingLabel}** rõ số (hoặc chọn nhập bằng tay bên dưới):`,
      {
        inline_keyboard: [[
          { text: "✏️ Nhập tay", callback_data: `tenant_meter_manual_${roomId}_${missingType}_${period}` },
          { text: "❌ Hủy bỏ", callback_data: "cancel_action" }
        ]]
      }
    );
    return;
  }

  const [yearStr, monthStr] = period.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const existingInvoice = await Invoice.findOne({ where: { roomId, month, year } });
  if (existingInvoice) return;

  try {
    const generated = await invoiceService.generateInvoice(
      { contractId: contract.id, roomId, month, year },
      landlordId
    );
    const genInvoice = generated?.invoice || {};
    const fullInvoice = genInvoice.totalAmount !== undefined
      ? genInvoice
      : (genInvoice.id ? await Invoice.findByPk(genInvoice.id) : null);
    const invoiceId = fullInvoice?.id || genInvoice.id;
    const qrCodeUrl = generated?.qrCodeUrl || genInvoice.qrCode || fullInvoice?.qrCodeUrl || null;
    const totalAmount = fullInvoice?.totalAmount ?? genInvoice.total ?? 0;
    const roomPrice = fullInvoice?.roomPrice ?? 0;
    const electricityTotal = fullInvoice?.electricityTotal ?? 0;
    const waterTotal = fullInvoice?.waterTotal ?? 0;
    const serviceTotal = fullInvoice?.serviceTotal ?? 0;

    const fmt = (v) => Number(v || 0).toLocaleString('vi-VN');
    const msg =
      `🧾 **HÓA ĐƠN THÁNG ${month}/${year} — PHÒNG ${escMd(contract.room.roomNumber)}**\n` +
      `----------------------------------\n` +
      `💰 **Tổng tiền:** ${fmt(totalAmount)} VNĐ\n` +
      `- Tiền phòng: ${fmt(roomPrice)} VNĐ\n` +
      `- Tiền điện: ${fmt(electricityTotal)} VNĐ\n` +
      `- Tiền nước: ${fmt(waterTotal)} VNĐ\n` +
      `- Dịch vụ: ${fmt(serviceTotal)} VNĐ\n\n` +
      `Vui lòng chọn phương thức thanh toán bên dưới:`;

    const payMarkup = {
      inline_keyboard: [[
        { text: "🏦 Đã chuyển khoản", callback_data: `tenant_paid_bank_${invoiceId}` },
        { text: "💵 Tiền mặt", callback_data: `tenant_paid_cash_${invoiceId}` }
      ]]
    };

    if (qrCodeUrl) {
      await sendTelegramPhoto(chatId, qrCodeUrl, msg, payMarkup);
    } else {
      await sendTelegramMessage(chatId, msg, payMarkup);
    }
  } catch (err) {
    console.warn('[telegramController] Lỗi tự xuất hóa đơn sau chốt số:', err.message);
  }
};

