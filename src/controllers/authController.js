const { Op } = require('sequelize');
const authService = require('../services/authService');
const notificationService = require('../services/notificationService');
const Plan = require('../models/Plan');
const User = require('../models/User');
const PlanUpgradeRequest = require('../models/PlanUpgradeRequest');
const adminService = require('../services/adminService');
const { isAnnualCycle, normalizeCycle, planPriceVnd, buildTransferCode } = require('../utils/planPricing');
const { sendError } = require('../utils/errors');

const COOKIE_OPTIONS = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
    path: '/api/auth',
    maxAge: 7 * 24 * 60 * 60 * 1000 // 7 ngày
};

exports.registerLandlord = async (req, res) => {
    try {
        const ip = req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress;
        const userAgent = req.headers['user-agent'];
        const result = await authService.registerLandlord({
            ...req.body,
            ip,
            userAgent
        });
        if (result.refreshToken) {
            res.cookie('refreshToken', result.refreshToken, COOKIE_OPTIONS);
        }
        res.status(201).json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.registerTenant = async (req, res) => {
    try {
        const ip = req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress;
        const userAgent = req.headers['user-agent'];
        const result = await authService.registerTenant({
            ...req.body,
            ip,
            userAgent
        });
        if (result.refreshToken) {
            res.cookie('refreshToken', result.refreshToken, COOKIE_OPTIONS);
        }
        res.status(201).json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.login = async (req, res) => {
    try {
        const ip = req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress;
        const userAgent = req.headers['user-agent'];
        const result = await authService.loginUser({
            identity: req.body.identity,
            password: req.body.password,
            ip,
            userAgent
        });
        if (result.refreshToken) {
            res.cookie('refreshToken', result.refreshToken, COOKIE_OPTIONS);
        }
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.refreshToken = async (req, res) => {
    try {
        const rawToken = req.cookies?.refreshToken || req.body?.refreshToken;
        const ip = req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress;
        const userAgent = req.headers['user-agent'];
        const result = await authService.refreshSession(rawToken, ip, userAgent);
        if (result.refreshToken) {
            res.cookie('refreshToken', result.refreshToken, COOKIE_OPTIONS);
        }
        res.json({
            accessToken: result.accessToken,
            token: result.accessToken
        });
    } catch (err) {
        res.clearCookie('refreshToken', { path: '/api/auth' });
        sendError(res, err);
    }
};

exports.logout = async (req, res) => {
    try {
        const rawToken = req.cookies?.refreshToken || req.body?.refreshToken;
        await authService.logoutUser(rawToken);
        res.clearCookie('refreshToken', { path: '/api/auth' });
        res.json({ message: 'Đăng xuất thành công' });
    } catch (err) {
        res.clearCookie('refreshToken', { path: '/api/auth' });
        sendError(res, err);
    }
};

exports.createTenant = async (req, res) => {
    try {
        const result = await authService.createTenant(req.user.id, req.body);
        res.status(201).json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.updateProfile = async (req, res) => {
    try {
        const result = await authService.updateProfile(req.user.id, req.body);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.changePassword = async (req, res) => {
    try {
        const result = await authService.changePassword(req.user.id, req.body);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.forgotPassword = async (req, res) => {
    try {
        const result = await authService.forgotPassword(req.body);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.resetPassword = async (req, res) => {
    try {
        const result = await authService.resetPassword(req.body);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

// Lấy danh sách toàn bộ các gói dịch vụ
exports.getPlans = async (req, res) => {
    try {
        const plans = await Plan.findAll({ order: [['id', 'ASC']] });
        res.json(plans);
    } catch (err) {
        const { sendError } = require('../utils/errors');
        sendError(res, err);
    }
};

/**
 * Đăng ký / nâng cấp gói cước cho chủ nhà.
 *
 * - Gói Miễn Phí: hạ cấp trực tiếp, không phát sinh thanh toán.
 * - Gói trả phí: CHỈ ghi nhận yêu cầu ở trạng thái `pending` kèm số tiền phải thu
 *   và nội dung chuyển khoản. Gói cước thật trên User chỉ được kích hoạt khi
 *   Webhook SePay xác nhận đã nhận đủ tiền (sepayService.processWebhookPayload).
 */
exports.upgradeRequest = async (req, res) => {
    try {
        const { planName, billingCycle = 'monthly' } = req.body;
        if (!planName) {
            return res.status(400).json({ message: "Vui lòng chọn gói cước muốn nâng cấp" });
        }

        const plan = await Plan.findOne({ where: { name: String(planName).toLowerCase() } });
        if (!plan) {
            return res.status(404).json({ message: "Gói cước không tồn tại trong hệ thống" });
        }

        const user = await User.findByPk(req.user.id);
        if (!user) {
            return res.status(404).json({ message: "Người dùng không tồn tại" });
        }

        const cycleText = isAnnualCycle(billingCycle) ? '1 Năm' : '1 Tháng';
        const userPayload = {
            id: user.id,
            name: user.name,
            email: user.email,
            phone: user.phone,
            plan: user.plan,
            planExpiresAt: user.planExpiresAt,
            role: req.user.roleData?.name || 'landlord'
        };

        // ─── 1. GÓI MIỄN PHÍ: hạ cấp trực tiếp, không cần thanh toán ─────────────
        if (plan.name === 'free') {
            user.plan = 'free';
            user.planExpiresAt = null;
            user.billingCycle = null;
            user.planSource = null;
            await user.save();

            // Khóa tài nguyên vượt hạn mức gói Free và xóa cache user ngay lập tức
            const planQuotaService = require('../services/planQuotaService');
            const userCache = require('../utils/userCache');
            await planQuotaService.reconcileQuotaLocksForUser(user.id, 'free');
            await userCache.del(user.id);

            // Người dùng đổi ý về gói Miễn Phí -> huỷ mọi yêu cầu nâng cấp đang chờ
            await PlanUpgradeRequest.update(
                { status: 'cancelled' },
                { where: { landlordId: user.id, status: 'pending' } }
            );

            await notificationService.createNotification(
                user.id,
                "Chuyển về gói Miễn Phí",
                `Tài khoản của bạn đã được chuyển về gói ${plan.name.toUpperCase()} thành công.`,
                'plan_expiry',
                user.id
            );

            return res.json({
                message: `Đã chuyển về gói ${plan.name.toUpperCase()} thành công!`,
                pending: false,
                user: { ...userPayload, plan: user.plan, planExpiresAt: user.planExpiresAt }
            });
        }

        // ─── 2. GÓI TRẢ PHÍ: chỉ ghi nhận yêu cầu chờ thanh toán ────────────────
        // TUYỆT ĐỐI không gán user.plan ở đây — việc kích hoạt gói phải do
        // Webhook SePay thực hiện sau khi xác nhận đã nhận đủ tiền.
        const amount = planPriceVnd(plan, billingCycle);
        if (!amount || amount <= 0) {
            return res.status(400).json({ message: "Gói cước này chưa được cấu hình giá. Vui lòng liên hệ ban quản trị." });
        }

        const cycle = normalizeCycle(billingCycle);

        const planService = require('../services/planService');
        const upgradeRequest = await planService.createOrReuseUpgradeRequest({
            landlordId: user.id,
            plan,
            billingCycle: cycle,
        });

        const reused = Boolean(
            upgradeRequest?.createdAt && (Date.now() - new Date(upgradeRequest.createdAt).getTime() > 5000)
        );
        if (!reused) {
            await notificationService.createNotification(
                user.id,
                "Đã ghi nhận yêu cầu nâng cấp gói dịch vụ",
                `Hệ thống đã ghi nhận yêu cầu nâng cấp gói ${plan.name.toUpperCase()} (${cycleText}). `
                + `Vui lòng chuyển khoản ${amount.toLocaleString('vi-VN')} VNĐ với nội dung "${upgradeRequest.transferCode}" `
                + `để gói cước được kích hoạt tự động.`,
                'plan_expiry',
                upgradeRequest.id
            );
        }

        return res.json({
            message: `Đã ghi nhận yêu cầu nâng cấp gói ${plan.name.toUpperCase()} (${cycleText}). `
                + `Vui lòng hoàn tất chuyển khoản để hệ thống kích hoạt gói cước.`,
            pending: true,
            request: {
                id: upgradeRequest.id,
                planName: upgradeRequest.planName,
                billingCycle: upgradeRequest.billingCycle,
                amount: parseFloat(upgradeRequest.amount),
                transferCode: upgradeRequest.transferCode,
                status: upgradeRequest.status
            },
            user: userPayload
        });
    } catch (err) {
        const { sendError } = require('../utils/errors');
        sendError(res, err);
    }
};

exports.getProfile = async (req, res) => {
    try {
        const result = await authService.getProfile(req.user.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

/**
 * Sinh deep-link liên kết Telegram Bot cho người dùng đang đăng nhập.
 * Sinh theo yêu cầu (lúc bấm nút) chứ không nhúng vào GET /profile, vì
 * /profile được Frontend polling liên tục trong lúc chờ thanh toán.
 */
exports.getTelegramLink = async (req, res) => {
    try {
        const result = await authService.generateTelegramLink(req.user.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

/**
 * Hủy liên kết Telegram Bot khỏi tài khoản đang đăng nhập.
 */
exports.unlinkTelegram = async (req, res) => {
    try {
        const result = await authService.unlinkTelegram(req.user.id);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
};

exports.createAppeal = async (req, res) => {
    try {
        const { email, title, message } = req.body;
        const result = await adminService.createLandlordTicket(email, title, message);
        res.status(201).json({ message: result.message });
    } catch (err) {
        sendError(res, err);
    }
};

/**
 * Hủy yêu cầu nâng cấp gói cước đang ở trạng thái pending của chính chủ nhà (T2.12/T3.7).
 */
exports.cancelUpgradeRequest = async (req, res) => {
    try {
        const requestId = req.params?.id || req.body?.id;
        const where = { landlordId: req.user.id, status: 'pending' };
        if (requestId) {
            where.id = Number(requestId);
        }

        const upgradeRequest = await PlanUpgradeRequest.findOne({
            where,
            order: [['createdAt', 'DESC']]
        });

        if (!upgradeRequest) {
            return res.status(404).json({ message: 'Không tìm thấy yêu cầu nâng cấp đang chờ xử lý' });
        }

        upgradeRequest.status = 'cancelled';
        if (typeof upgradeRequest.save === 'function') {
            await upgradeRequest.save();
        } else {
            await PlanUpgradeRequest.update(
                { status: 'cancelled' },
                { where: { id: upgradeRequest.id } }
            );
        }

        return res.status(200).json({
            message: 'Đã hủy yêu cầu nâng cấp gói dịch vụ thành công',
            request: {
                id: upgradeRequest.id,
                planName: upgradeRequest.planName,
                billingCycle: upgradeRequest.billingCycle,
                status: upgradeRequest.status
            }
        });
    } catch (err) {
        sendError(res, err);
    }
};