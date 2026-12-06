/**
 * Unit test cho planQuotaService.js (Mức 2: Chọn 1 lần khi hạ gói, chống hoán đổi qua lại).
 */
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const User = require('../src/models/User');
const Building = require('../src/models/Building');
const Room = require('../src/models/Room');
const Contract = require('../src/models/Contract');
const Plan = require('../src/models/Plan');
const userCache = require('../src/utils/userCache');

const planQuotaService = require('../src/services/planQuotaService');

const restores = [];
const stub = (obj, key, fn) => {
    const orig = obj[key];
    obj[key] = fn;
    restores.push(() => { obj[key] = orig; });
};
afterEach(() => { while (restores.length) restores.pop()(); });

describe('planQuotaService - reconcileQuotaLocksForUser', () => {
    test('hạ về gói free (1 tòa, 5 phòng/tòa): ưu tiên giữ tòa & phòng có hợp đồng active, khóa phần vượt và reset quotaSelectionLocked = false', async () => {
        const buildings = [
            { id: 1, landlordId: 99, isPlanLocked: false, createdAt: new Date('2026-01-01') },
            { id: 2, landlordId: 99, isPlanLocked: false, createdAt: new Date('2026-01-02') },
        ];
        const rooms = [
            { id: 101, buildingId: 1, isPlanLocked: false, createdAt: new Date('2026-01-01') },
            { id: 102, buildingId: 1, isPlanLocked: false, createdAt: new Date('2026-01-02') },
            { id: 103, buildingId: 1, isPlanLocked: false, createdAt: new Date('2026-01-03') },
            { id: 104, buildingId: 1, isPlanLocked: false, createdAt: new Date('2026-01-04') },
            { id: 105, buildingId: 1, isPlanLocked: false, createdAt: new Date('2026-01-05') },
            { id: 106, buildingId: 1, isPlanLocked: false, createdAt: new Date('2026-01-06') },
            { id: 201, buildingId: 2, isPlanLocked: false, createdAt: new Date('2026-01-01') },
        ];
        // Room 106 và 101 có hợp đồng active, tòa 1 có nhiều hợp đồng active hơn tòa 2 (2 vs 0)
        const activeContracts = [
            { roomId: 106 },
            { roomId: 101 },
        ];
        const updatedBuildingCalls = [];
        const updatedRoomCalls = [];
        const updatedUserCalls = [];

        stub(Plan, 'findOne', async () => ({ name: 'free', maxBuildings: 1, maxRoomsPerBuilding: 5 }));
        stub(Building, 'findAll', async () => buildings);
        stub(Room, 'findAll', async () => rooms);
        stub(Contract, 'findAll', async () => activeContracts);
        stub(Building, 'update', async (values, opts) => {
            updatedBuildingCalls.push({ values, where: opts.where });
            return [1];
        });
        stub(Room, 'update', async (values, opts) => {
            updatedRoomCalls.push({ values, where: opts.where });
            return [1];
        });
        stub(User, 'update', async (values, opts) => {
            updatedUserCalls.push({ values, where: opts.where });
            return [1];
        });
        stub(userCache, 'del', async () => {});

        const res = await planQuotaService.reconcileQuotaLocksForUser(99, 'free');

        assert.equal(res.unlockedBuildings.length, 1);
        assert.equal(res.unlockedBuildings[0], 1);
        assert.deepEqual(res.lockedBuildings, [2]);
        // Phòng 106 có hợp đồng active phải được giữ lại; 1 phòng không active (105) bị khóa
        assert.ok(res.unlockedRooms.includes(106));
        assert.ok(res.unlockedRooms.includes(101));
        assert.equal(res.unlockedRooms.length, 5);
        assert.ok(res.lockedRooms.includes(201));
        assert.equal(res.lockedRooms.length, 2);
        assert.ok(updatedUserCalls.some((c) => c.values.quotaSelectionLocked === false));
    });

    test('nâng lên gói pro (-1, -1): mở khóa toàn bộ tòa nhà và phòng, reset quotaSelectionLocked = false', async () => {
        const updatedBuildingCalls = [];
        const updatedRoomCalls = [];
        const updatedUserCalls = [];

        stub(Plan, 'findOne', async () => ({ name: 'pro', maxBuildings: -1, maxRoomsPerBuilding: -1 }));
        stub(Building, 'findAll', async () => [{ id: 1 }, { id: 2 }]);
        stub(Building, 'update', async (values, opts) => {
            updatedBuildingCalls.push({ values, where: opts.where });
            return [2];
        });
        stub(Room, 'update', async (values, opts) => {
            updatedRoomCalls.push({ values, where: opts.where });
            return [5];
        });
        stub(User, 'update', async (values, opts) => {
            updatedUserCalls.push({ values, where: opts.where });
            return [1];
        });
        stub(userCache, 'del', async () => {});

        const res = await planQuotaService.reconcileQuotaLocksForUser(99, 'pro');

        assert.equal(res.unlimited, true);
        assert.equal(updatedBuildingCalls[0].values.isPlanLocked, false);
        assert.equal(updatedRoomCalls[0].values.isPlanLocked, false);
        assert.equal(updatedUserCalls[0].values.quotaSelectionLocked, false);
    });

    test('nâng lên gói basic (5 tòa, 20 phòng/tòa): tự động mở khóa tòa & phòng nằm trong hạn mức và reset quotaSelectionLocked = false', async () => {
        const buildings = [
            { id: 1, landlordId: 99, isPlanLocked: false, createdAt: new Date('2026-01-01') },
            { id: 2, landlordId: 99, isPlanLocked: true, createdAt: new Date('2026-01-02') },
        ];
        const rooms = [
            { id: 101, buildingId: 1, isPlanLocked: false, createdAt: new Date('2026-01-01') },
            { id: 102, buildingId: 1, isPlanLocked: true, createdAt: new Date('2026-01-02') },
            { id: 201, buildingId: 2, isPlanLocked: true, createdAt: new Date('2026-01-01') },
            { id: 202, buildingId: 2, isPlanLocked: true, createdAt: new Date('2026-01-02') },
        ];
        const updatedBuildingCalls = [];
        const updatedRoomCalls = [];
        const updatedUserCalls = [];

        stub(Plan, 'findOne', async () => ({ name: 'basic', maxBuildings: 5, maxRoomsPerBuilding: 20 }));
        stub(Building, 'findAll', async () => buildings);
        stub(Room, 'findAll', async () => rooms);
        stub(Contract, 'findAll', async () => []);
        stub(Building, 'update', async (values, opts) => {
            updatedBuildingCalls.push({ values, where: opts.where });
            return [2];
        });
        stub(Room, 'update', async (values, opts) => {
            updatedRoomCalls.push({ values, where: opts.where });
            return [4];
        });
        stub(User, 'update', async (values, opts) => {
            updatedUserCalls.push({ values, where: opts.where });
            return [1];
        });
        stub(userCache, 'del', async () => {});

        const res = await planQuotaService.reconcileQuotaLocksForUser(99, 'basic');

        assert.equal(res.unlimited, false);
        assert.deepEqual(res.unlockedBuildings, [1, 2]);
        assert.deepEqual(res.lockedBuildings, []);
        assert.deepEqual(res.unlockedRooms, [101, 102, 201, 202]);
        assert.deepEqual(res.lockedRooms, []);
        assert.equal(updatedBuildingCalls[0].values.isPlanLocked, false);
        assert.equal(updatedRoomCalls[0].values.isPlanLocked, false);
        assert.equal(updatedUserCalls[0].values.quotaSelectionLocked, false);
    });
});

describe('planQuotaService - applyUserQuotaSelection (Mức 2)', () => {
    test('lần chọn đầu tiên (quotaSelectionLocked = false) cho phép chọn tòa & phòng hợp lệ và chốt quotaSelectionLocked = true', async () => {
        const user = { id: 99, plan: 'free', quotaSelectionLocked: false };
        const buildings = [
            { id: 1, landlordId: 99, isPlanLocked: false },
            { id: 2, landlordId: 99, isPlanLocked: true },
        ];
        const rooms = [
            { id: 101, buildingId: 1, isPlanLocked: false },
            { id: 201, buildingId: 2, isPlanLocked: true },
            { id: 202, buildingId: 2, isPlanLocked: true },
        ];
        const userUpdates = [];

        stub(User, 'findByPk', async () => user);
        stub(Plan, 'findOne', async () => ({ name: 'free', maxBuildings: 1, maxRoomsPerBuilding: 5 }));
        stub(Building, 'findAll', async () => buildings);
        stub(Room, 'findAll', async () => rooms);
        stub(Building, 'update', async () => [1]);
        stub(Room, 'update', async () => [1]);
        stub(User, 'update', async (values) => { userUpdates.push(values); return [1]; });
        stub(userCache, 'del', async () => {});

        const res = await planQuotaService.applyUserQuotaSelection(99, {
            activeBuildingIds: [2],
            activeRoomIds: [201, 202],
        });

        assert.deepEqual(res.activeBuildingIds, [2]);
        assert.deepEqual(res.activeRoomIds, [201, 202]);
        assert.equal(res.quotaSelectionLocked, true);
        assert.ok(userUpdates.some((u) => u.quotaSelectionLocked === true));
    });

    test('từ chối 400 nếu chọn vượt quá maxBuildings hoặc maxRoomsPerBuilding', async () => {
        const user = { id: 99, plan: 'free', quotaSelectionLocked: false };
        stub(User, 'findByPk', async () => user);
        stub(Plan, 'findOne', async () => ({ name: 'free', maxBuildings: 1, maxRoomsPerBuilding: 5 }));
        stub(Building, 'findAll', async () => [
            { id: 1, landlordId: 99, isPlanLocked: false },
            { id: 2, landlordId: 99, isPlanLocked: true },
        ]);
        stub(Room, 'findAll', async () => []);

        await assert.rejects(
            () => planQuotaService.applyUserQuotaSelection(99, { activeBuildingIds: [1, 2], activeRoomIds: [] }),
            (err) => err.statusCode === 400
        );
    });

    test('đã chốt lựa chọn (quotaSelectionLocked = true) và không có slot trống -> chặn 403 chống hoán đổi', async () => {
        const user = { id: 99, plan: 'free', quotaSelectionLocked: true };
        stub(User, 'findByPk', async () => user);
        stub(Plan, 'findOne', async () => ({ name: 'free', maxBuildings: 1, maxRoomsPerBuilding: 5 }));
        stub(Building, 'findAll', async () => [
            { id: 1, landlordId: 99, isPlanLocked: false },
            { id: 2, landlordId: 99, isPlanLocked: true },
        ]);
        stub(Room, 'findAll', async () => [
            { id: 101, buildingId: 1, isPlanLocked: false },
            { id: 102, buildingId: 1, isPlanLocked: false },
            { id: 103, buildingId: 1, isPlanLocked: false },
            { id: 104, buildingId: 1, isPlanLocked: false },
            { id: 105, buildingId: 1, isPlanLocked: false },
            { id: 201, buildingId: 2, isPlanLocked: true },
        ]);

        await assert.rejects(
            () => planQuotaService.applyUserQuotaSelection(99, { activeBuildingIds: [2], activeRoomIds: [201] }),
            (err) => err.statusCode === 403
        );
    });

    test('đã chốt nhưng vừa xóa bớt phòng active -> cho mở khóa thêm phòng bị khóa để lấp slot, nhưng chặn nếu bỏ chọn phòng đang active', async () => {
        const user = { id: 99, plan: 'free', quotaSelectionLocked: true };
        stub(User, 'findByPk', async () => user);
        stub(Plan, 'findOne', async () => ({ name: 'free', maxBuildings: 1, maxRoomsPerBuilding: 5 }));
        stub(Building, 'findAll', async () => [
            { id: 1, landlordId: 99, isPlanLocked: false },
        ]);
        stub(Room, 'findAll', async () => [
            { id: 101, buildingId: 1, isPlanLocked: false },
            { id: 102, buildingId: 1, isPlanLocked: false },
            { id: 103, buildingId: 1, isPlanLocked: false },
            { id: 104, buildingId: 1, isPlanLocked: false },
            { id: 106, buildingId: 1, isPlanLocked: true },
            { id: 107, buildingId: 1, isPlanLocked: true },
        ]);
        stub(Building, 'update', async () => [1]);
        stub(Room, 'update', async () => [1]);
        stub(User, 'update', async () => [1]);
        stub(userCache, 'del', async () => {});

        // Cố tình bỏ 101 để đổi sang 106 và 107 -> phải bị chặn 403
        await assert.rejects(
            () => planQuotaService.applyUserQuotaSelection(99, {
                activeBuildingIds: [1],
                activeRoomIds: [102, 103, 104, 106, 107],
            }),
            (err) => err.statusCode === 403
        );

        // Giữ nguyên 101..104 và mở khóa thêm 106 -> hợp lệ
        const res = await planQuotaService.applyUserQuotaSelection(99, {
            activeBuildingIds: [1],
            activeRoomIds: [101, 102, 103, 104, 106],
        });
        assert.deepEqual(res.activeRoomIds, [101, 102, 103, 104, 106]);
    });
});

describe('planQuotaService - assert not locked', () => {
    test('ném 403 PLAN_QUOTA_LOCKED khi tòa nhà hoặc phòng bị isPlanLocked', () => {
        assert.throws(
            () => planQuotaService.assertBuildingNotPlanLocked({ id: 1, isPlanLocked: true }),
            (err) => err.statusCode === 403 && err.code === 'PLAN_QUOTA_LOCKED'
        );
        assert.throws(
            () => planQuotaService.assertRoomNotPlanLocked({ id: 2, isPlanLocked: true }),
            (err) => err.statusCode === 403 && err.code === 'PLAN_QUOTA_LOCKED'
        );
        assert.doesNotThrow(() => planQuotaService.assertBuildingNotPlanLocked({ id: 1, isPlanLocked: false }));
        assert.doesNotThrow(() => planQuotaService.assertRoomNotPlanLocked({ id: 2, isPlanLocked: false }));
    });
});
