/**
 * Helper chuyển đổi tên địa danh (trường học, bệnh viện, khu vực...) thành tọa độ (lat, lng)
 * thông qua Nominatim OpenStreetMap và fallback sang Photon. Không lưu dữ liệu vào DB.
 */
exports.geocodeLandmark = async (landmark, cityHint = '', fetchImpl = fetch) => {
    const raw = String(landmark || '').trim();
    if (!raw || typeof fetchImpl !== 'function') return null;

    const queryParts = [raw];
    if (cityHint && !raw.toLowerCase().includes(String(cityHint).toLowerCase())) {
        queryParts.push(String(cityHint).trim());
    }
    queryParts.push('Việt Nam');
    const q = queryParts.join(', ');

    try {
        const nomUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=vn&q=${encodeURIComponent(q)}`;
        const nomRes = await fetchImpl(nomUrl, {
            headers: {
                'Accept-Language': 'vi',
                'User-Agent': 'HomeSync-RentalApp/1.0',
            },
            signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(3500) : undefined,
        });
        if (nomRes?.ok) {
            const list = await nomRes.json();
            if (Array.isArray(list) && list.length > 0) {
                const lat = Number(list[0].lat);
                const lng = Number(list[0].lon);
                if (Number.isFinite(lat) && Number.isFinite(lng)) {
                    return {
                        lat,
                        lng,
                        displayName: String(list[0].display_name || raw),
                    };
                }
            }
        }
    } catch {
        // Bỏ qua lỗi Nominatim để thử Photon fallback
    }

    try {
        const photonUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=1`;
        const photonRes = await fetchImpl(photonUrl, {
            signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(3500) : undefined,
        });
        if (photonRes?.ok) {
            const data = await photonRes.json();
            const feat = Array.isArray(data?.features) ? data.features[0] : null;
            const coords = feat?.geometry?.coordinates;
            if (Array.isArray(coords) && coords.length >= 2) {
                const lng = Number(coords[0]);
                const lat = Number(coords[1]);
                if (Number.isFinite(lat) && Number.isFinite(lng)) {
                    const p = feat.properties || {};
                    const displayName = [p.name, p.street, p.city || p.state].filter(Boolean).join(', ') || raw;
                    return { lat, lng, displayName };
                }
            }
        }
    } catch {
        // Bỏ qua lỗi Photon, trả null để fallback về tìm từ khóa
    }

    return null;
};
