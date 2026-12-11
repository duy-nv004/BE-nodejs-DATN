// Tài khoản ngân hàng của hệ thống (env). Dùng cho thanh toán gói cước và làm
// fallback cho QR hóa đơn khi chủ nhà chưa cấu hình tài khoản nhận tiền (I2).
const systemBank = () => ({
    bankId: process.env.BANK_ID || 'MB',
    bankAccount: process.env.BANK_ACCOUNT || '0383808466',
    bankName: process.env.BANK_NAME || 'HOMESYNC',
});

exports.systemBank = systemBank;

/**
 * Ưu tiên dùng tài khoản ngân hàng của chủ nhà nếu đã cấu hình đủ bankId & bankAccount;
 * nếu chưa thì fallback về systemBank().
 */
exports.resolveBankForLandlord = (landlord) => {
    if (landlord?.bankId && landlord?.bankAccount) {
        return {
            bankId: String(landlord.bankId).trim(),
            bankAccount: String(landlord.bankAccount).trim(),
            bankName: String(landlord.bankAccountName || landlord.name || '').trim() || systemBank().bankName,
        };
    }
    return systemBank();
};
