const { Op } = require("sequelize");
const User = require("../models/User");
const Role = require("../models/Role");
const Contract = require("../models/Contract");
const Room = require("../models/Room");
const Building = require("../models/Building");
const Invoice = require("../models/Invoice");
const SupportRequest = require("../models/SupportRequest");
const PlanUpgradeRequest = require("../models/PlanUpgradeRequest");
const SePayEvent = require("../models/SePayEvent");
const LandlordTicket = require("../models/LandlordTicket");
const axios = require("axios");
const supportService = require("../services/supportService");
const invoiceService = require("../services/invoiceService");
const { getRedisClient } = require("../config/redis");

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

// Danh sách lệnh Telegram hiển thị ở nút Menu theo từng vai trò
const ROLE_COMMANDS = {
  landlord: [
    { command: "menu", description: "Mở bảng nút bấm nhanh" },
    { command: "doanhthu", description: "Xem doanh thu tháng hiện tại" },
    { command: "phongtrong", description: "Thống kê phòng trống" },
    { command: "suco", description: "Sự cố chờ xử lý" },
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
          { text: "📊 Doanh thu tháng này", callback_data: "landlord_revenue" },
          { text: "🏢 Thống kê phòng trống", callback_data: "landlord_rooms" }
        ],
        [
          { text: "🔧 Sự cố chờ xử lý", callback_data: "landlord_pending_issues" },
          { text: "❓ Mục lục lệnh", callback_data: "show_help" }
        ]
      ]
    };
  } else if (roleName === "tenant") {
    return {
      inline_keyboard: [
        [
          { text: "💵 Hóa đơn hiện tại", callback_data: "tenant_invoice" },
          { text: "📜 Chi tiết hợp đồng", callback_data: "tenant_contract" }
        ],
        [
          { text: "🔧 Báo hỏng thiết bị", callback_data: "tenant_report_issue" },
          { text: "📞 Thông tin chủ nhà", callback_data: "tenant_landlord" }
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
          { text: "📊 Thống kê hệ thống", callback_data: "admin_stats" },
          { text: "⬆️ Yêu cầu nâng cấp", callback_data: "admin_upgrades" }
        ],
        [
          { text: "💳 Nhật ký SePay", callback_data: "admin_sepay" },
          { text: "🎫 Ticket kháng nghị", callback_data: "admin_tickets" }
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

          for (const contract of contracts) {
            const roomLabel = contracts.length > 1 ? ` - PHÒNG ${escMd(contract.room?.roomNumber)}` : '';
            const latestInvoice = await Invoice.findOne({
              where: { contractId: contract.id },
              order: [['year', 'DESC'], ['month', 'DESC']]
            });

            if (!latestInvoice) {
              await sendTelegramMessage(chatId, `📅 Phòng ${escMd(contract.room?.roomNumber || '')} chưa được tạo hóa đơn nào.`);
              continue;
            }

            const msg = `🔔 **HÓA ĐƠN THÁNG ${latestInvoice.month}/${latestInvoice.year}${roomLabel}**\n` +
              `----------------------------------\n` +
              `💰 **Tổng tiền:** ${formatMoney(latestInvoice.totalAmount)} VNĐ\n` +
              `📌 **Trạng thái:** ${latestInvoice.isPaid ? '🟢 Đã thanh toán' : '🔴 Chưa thanh toán'}\n\n` +
              `📍 **Chi tiết:**\n` +
              `- Tiền phòng: ${formatMoney(latestInvoice.roomPrice)} VNĐ\n` +
              `- Tiền điện: ${formatMoney(latestInvoice.electricityTotal)} VNĐ\n` +
              `- Tiền nước: ${formatMoney(latestInvoice.waterTotal)} VNĐ\n` +
              `- Tiền dịch vụ: ${formatMoney(latestInvoice.serviceTotal)} VNĐ`;

            if (latestInvoice.isPaid) {
              await sendTelegramMessage(chatId, msg);
            } else {
              const qrCodeUrl = latestInvoice.qrCodeUrl;
              if (qrCodeUrl) {
                await sendTelegramPhoto(chatId, qrCodeUrl, msg + `\n\n📸 *Quét mã QR để thanh toán nhanh:*`);
              } else {
                await sendTelegramMessage(chatId, msg + `\n\n*(Chưa có mã QR thanh toán)*`);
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

    // 2. XỬ LÝ TIN NHẮN VĂN BẢN ĐẾN (MESSAGE)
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
        if (session.step === 'WAITING_FOR_ISSUE_DESC') {
          // Xóa session
          await deleteSession(chatId.toString());

          // Tạo yêu cầu qua service: kiểm tra hợp đồng còn hiệu lực và tạo thông báo web + Telegram cho chủ nhà
          let newRequest;
          let createResult;
          try {
            createResult = await supportService.createTenantRequest(session.userId, {
              description: text,
              roomId: session.roomId
            });
            newRequest = createResult.supportRequest;
          } catch (err) {
            await sendTelegramMessage(chatId, `❌ ${err.statusCode ? err.message : 'Không thể gửi báo hỏng, vui lòng thử lại.'}`);
            return res.status(200).send("OK");
          }

          await sendTelegramMessage(chatId, "✅ Đã gửi báo hỏng thành công đến chủ nhà!");

          // Nếu supportService chưa gửi Telegram (VD khi unit test stub createTenantRequest), gửi fallback có escape Markdown
          if (!createResult?.telegramNotified) {
            const room = await Room.findByPk(session.roomId, {
              include: {
                model: Building,
                as: 'building',
                include: {
                  model: User,
                  as: 'landlord'
                }
              }
            });

            if (room && room.building && room.building.landlord && room.building.landlord.telegramChatId) {
              const landlordChatId = room.building.landlord.telegramChatId;
              const landlordMessage = `🚨 **KHÁCH THUÊ PHÒNG ${escMd(room.roomNumber)} BÁO HỎNG!**\n` +
                `🏢 Tòa nhà: ${escMd(room.building.name)}\n` +
                `🔧 Nội dung sự cố: *"${escMd(text)}"*\n\n` +
                `Hãy cập nhật tiến trình xử lý dưới đây:`;
              
              const landlordActionMarkup = {
                inline_keyboard: [
                  [
                    { text: "🛠️ Đang tiến hành sửa", callback_data: `landlord_status_repairing_${newRequest.id}` },
                    { text: "✅ Đã giải quyết xong", callback_data: `landlord_status_resolved_${newRequest.id}` }
                  ]
                ]
              };

              await sendTelegramMessage(landlordChatId, landlordMessage, landlordActionMarkup);
            }
          }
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

