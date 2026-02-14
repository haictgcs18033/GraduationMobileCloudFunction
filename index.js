const functions = require("firebase-functions");
const admin = require("firebase-admin");
const { GoogleAuth } = require("google-auth-library");
admin.initializeApp();
admin.firestore().settings({
  ignoreUndefinedProperties: true,
});
const { FieldValue } = admin.firestore;
// Hàm lấy tuần trong năm
function getWeekNumber(d) {
  const oneJan = new Date(d.getFullYear(), 0, 1);
  return Math.ceil(
    ((d.getTime() - oneJan.getTime()) / 86400000 + oneJan.getDay() + 1) / 7,
  );
}
// Logic reset weeklySteps
async function resetWeeklyStepsLogic() {
  const usersSnap = await admin.firestore().collection("users").get();
  const batch = admin.firestore().batch();
  usersSnap.docs.forEach((doc) => {
    batch.update(doc.ref, { weeklySteps: FieldValue.delete() });
  });
  await batch.commit();
  console.log("✅ Weekly steps reset for all users");
}

const db = admin.firestore();
exports.resetWeeklySteps = functions.pubsub
  .schedule("30 0 * * 0")
  .timeZone("Asia/Tokyo")
  .onRun(async () => {
    console.log("🔁 Running weeklySteps reset...");

    try {
      const usersSnap = await db.collection("users").get();
      const batch = db.batch();

      usersSnap.forEach((doc) => {
        const data = doc.data();
        const weekMaxStep = data.weekMaxStep ?? 0;

        batch.update(doc.ref, {
          weekMaxStepChallenge: weekMaxStep,
          weekMaxStep: 0,
        });
      });

      await batch.commit();
      console.log("✅ Weekly steps reset completed");
    } catch (err) {
      console.error("❌ Error resetting weeklySteps:", err);
    }
  });
function roundToNiceNumber(step, unit = 1000) {
  return Math.round(step / unit) * unit;
}

exports.assignWeeklyChallenge = functions.pubsub
  .schedule("0 0 * * 0")
  // .schedule("30 21 21 1 *")
  .timeZone("Asia/Tokyo")
  .onRun(async () => {
    try {
      console.log("Bắt đầu gán weekly community challenge...");

      // 1️⃣ Lấy tất cả users
      const usersSnapshot = await db.collection("users").get();
      const users = usersSnapshot.docs.map((doc) => ({
        id: doc.id,
        ...doc.data(),
      }));

      // 2️⃣ Nhóm users theo region + ageGroup + level
      const groups = {};
      users.forEach((user) => {
        const key = `${user.area}_${user.ageGroup}_${user.level}`;
        if (!groups[key]) groups[key] = [];
        groups[key].push(user);
      });

      // 3️⃣ Tạo challenge cho từng nhóm
      for (const key in groups) {
        const groupUsers = groups[key];

        // Tính tổng steps và số lượng dựa trên weekMaxStep
        let totalSteps = 0;
        let count = 0;
        groupUsers.forEach((user) => {
          if (user.weekMaxStep) {
            totalSteps += user.weekMaxStep;
            count++;
          }
        });

        const avgStepsRaw = Math.round(totalSteps / count);
        const avgSteps = roundToNiceNumber(avgStepsRaw, 1000);
        console.log(`Nhóm ${key} trung bình bước: ${avgSteps}`);

        // 4️⃣ Tạo nội dung challenge dựa trên mức trung bình
        const challengeContent = {
          title: `${avgSteps} 歩数制覇`,
          level: groupUsers[0].level ?? "初心者",
          step: avgSteps,
          progress: 0,
          leftTime: 7,
          week: getWeekNumber(new Date()),
          createdAt: new Date(),
          exp: 100,
        };

        // 5️⃣ Gán challenge cho từng user trong nhóm (chia batch ≤ 500)
        const batchSize = 500;
        for (let i = 0; i < groupUsers.length; i += batchSize) {
          const batch = db.batch();
          const slice = groupUsers.slice(i, i + batchSize);
          slice.forEach((user) => {
            const docRef = db.collection("communityChallenges").doc();
            batch.set(docRef, {
              userId: user.id,
              challenge: challengeContent,
            });
          });
          await batch.commit();
        }

        console.log(`Gán challenge cho nhóm ${key} thành công!`);
      }

      console.log("Hoàn tất gán weekly community challenge.");
      return null;
    } catch (error) {
      console.error("Lỗi khi gán weekly challenge:", error);
      return null;
    }
  });

exports.deleteExpiredCommunityChallenges = functions.pubsub
  .schedule("55 23 * * 6") // 0:05 JST mỗi ngày (chạy sau khi giảm leftTime)
  .timeZone("Asia/Tokyo")
  .onRun(async () => {
    try {
      console.log("🗑️ Bắt đầu xoá community challenges hết hạn...");

      const snapshot = await db
        .collection("communityChallenges")
        .where("challenge.leftTime", "<=", 0)
        .get();

      if (snapshot.empty) {
        console.log("✅ Không có challenge hết hạn");
        return null;
      }

      const batchSize = 500;
      let batch = db.batch();
      let count = 0;

      for (const doc of snapshot.docs) {
        batch.delete(doc.ref);
        count++;

        if (count % batchSize === 0) {
          await batch.commit();
          batch = db.batch();
        }
      }

      await batch.commit();

      console.log(`✅ Đã xoá ${count} community challenges`);
      return null;
    } catch (error) {
      console.error("❌ Lỗi khi xoá challenge:", error);
      return null;
    }
  });
exports.decreaseCommunityChallengeLeftTime = functions.pubsub
  .schedule("50 23 * * *") // 0:00 JST mỗi ngày
  .timeZone("Asia/Tokyo")
  .onRun(async () => {
    try {
      console.log("⏳ Bắt đầu giảm leftTime cho community challenges...");

      const snapshot = await db
        .collection("communityChallenges")
        .where("challenge.leftTime", ">", 0)
        .get();

      if (snapshot.empty) {
        console.log("✅ Không có challenge nào cần cập nhật");
        return null;
      }

      const batchSize = 500;
      let batch = db.batch();
      let count = 0;

      for (const doc of snapshot.docs) {
        const ref = doc.ref;
        const data = doc.data();
        const leftTime = data.challenge.leftTime;

        const newLeftTime = leftTime - 1;

        batch.update(ref, {
          "challenge.leftTime": newLeftTime,
          ...(newLeftTime === 0 && { "challenge.isExpired": true }),
        });

        count++;

        if (count % batchSize === 0) {
          await batch.commit();
          batch = db.batch();
        }
      }

      await batch.commit();

      console.log(`✅ Đã cập nhật ${count} challenge`);
      return null;
    } catch (error) {
      console.error("❌ Lỗi khi giảm leftTime:", error);
      return null;
    }
  });
exports.generateWeeklyStepsCron = functions.pubsub
  .schedule("59 23 * * 6") // Chủ nhật
  .timeZone("Asia/Tokyo")
  .onRun(async () => {
    const db = admin.firestore();
    const usersSnap = await db.collection("users").get();

    const labels = ["日", "月", "火", "水", "木", "金", "土"];
    const today = new Date();

    const batch = db.batch();

    usersSnap.forEach((doc) => {
      const weeklySteps = labels.map((label, index) => {
        const d = new Date(today);
        d.setDate(today.getDate() - today.getDay() + index);

        return {
          label,
          date: d.toISOString().split("T")[0],
          steps: 0, // reset
        };
      });

      batch.update(doc.ref, { weeklySteps });
    });

    await batch.commit();
    console.log("✅ Weekly steps generated for all users");
  });
async function updateMonthlyStepsForUser(userId) {
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);

  // Lấy stepRecords của user trong tháng
  const stepsSnap = await db
    .collection("stepRecords")
    .where("userId", "==", userId)
    .where("date", ">=", monthStart)
    .where("date", "<=", monthEnd)
    .get();

  const stepsMap = {};
  stepsSnap.docs.forEach((d) => {
    const data = d.data();
    const dateStr = data.date.toDate().toISOString().split("T")[0];
    stepsMap[dateStr] = data.steps;
  });

  const monthlySteps = [];
  const daysInMonth = monthEnd.getDate();

  for (let day = 1; day <= daysInMonth; day++) {
    const date = new Date(now.getFullYear(), now.getMonth(), day);
    const dateStr = date.toISOString().split("T")[0];

    monthlySteps.push({
      label: String(day).padStart(2, "0"),
      date: dateStr,
      steps: stepsMap[dateStr] || 0,
    });
  }

  await db.collection("users").doc(userId).update({
    monthlySteps,
  });

  console.log(`✅ monthlySteps initialized for user ${userId}`);
}
async function generateWeekStep(userId) {
  // 1. Xác định ngày bắt đầu của tuần (Chủ Nhật gần nhất)
  // Để chính xác hơn với giờ Nhật Bản (UTC+9)
  const now = new Date();
  const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000);

  const dayOfWeek = jstNow.getUTCDay(); // 0 (CN) -> 6 (T7)

  const sunday = new Date(jstNow);
  sunday.setUTCDate(jstNow.getUTCDate() - dayOfWeek);
  sunday.setUTCHours(0, 0, 0, 0);

  const labels = ["日", "月", "火", "水", "木", "金", "土"];
  const weeklySteps = [];

  // 2. Loop tạo mảng 7 ngày
  for (let i = 0; i < 7; i++) {
    const currentDate = new Date(sunday);
    currentDate.setUTCDate(sunday.getUTCDate() + i);

    // Lấy định dạng YYYY-MM-DD
    const dateString = currentDate.toISOString().split("T")[0];

    weeklySteps.push({
      date: dateString,
      label: labels[i],
      steps: 0,
    });
  }

  try {
    // Sửa lỗi: .doc(userId) thay vì .document(userId)
    await db.collection("users").doc(userId).set(
      {
        weeklySteps: weeklySteps,
      },
      { merge: true },
    );

    console.log(`✅ Successfully generated weekly data for user: ${userId}`);
  } catch (error) {
    console.error("❌ Error generating weekly data:", error);
    throw error; // Throw để hàm cha catch được
  }
}
exports.updateMonthlyStepsFull = functions.pubsub
  .schedule("5 0 1 * *")
  .timeZone("Asia/Tokyo")
  .onRun(async () => {
    try {
      console.log("⏳ Bắt đầu cập nhật monthlySteps cho tất cả users");

      const usersSnap = await db.collection("users").get();

      for (const doc of usersSnap.docs) {
        await updateMonthlyStepsForUser(doc.id);
      }

      console.log("✅ Hoàn tất cập nhật monthlySteps");
      return null;
    } catch (error) {
      console.error("❌ Lỗi:", error);
      return null;
    }
  });
exports.onUserCreate = functions.auth.user().onCreate(async (user) => {
  try {
    const userId = user.uid;

    console.log(`👤 User mới được tạo: ${userId}`);

    // đảm bảo document users/{uid} tồn tại
    await db.collection("users").doc(userId).set(
      {
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    await Promise.all([
      updateMonthlyStepsForUser(userId),
      generateWeekStep(userId),
    ]);

    return null;
  } catch (error) {
    console.error("❌ Lỗi khi init monthlySteps cho user mới:", error);
    return null;
  }
});

function buildYearlyStep(year, yearStepsMap = {}) {
  const result = [];

  for (let month = 1; month <= 12; month++) {
    const label = String(month).padStart(2, "0"); // "01" → "12"

    result.push({
      label,
      date: `01/${label}/${year}`, // ✅ ngày đầu tiên mỗi tháng
      steps: yearStepsMap[label] || 0,
    });
  }

  return result;
}
async function updateYearlyStepForUser(userId, year) {
  const start = new Date(year, 0, 1); // 01/01/year
  const end = new Date(year + 1, 0, 1); // 01/01/year+1

  const stepsSnap = await db
    .collection("stepRecords")
    .where("userId", "==", userId)
    .where("date", ">=", start)
    .where("date", "<", end)
    .get();

  const yearStepsMap = {};

  stepsSnap.docs.forEach((doc) => {
    const data = doc.data();
    const date = data.date.toDate();
    const monthLabel = String(date.getMonth() + 1).padStart(2, "0");

    yearStepsMap[monthLabel] =
      (yearStepsMap[monthLabel] || 0) + (data.steps || 0);
  });

  const yearlyStep = buildYearlyStep(year, yearStepsMap);

  await db.collection("users").doc(userId).update({
    yearlyStep,
  });

  console.log(`✅ yearlyStep updated for user ${userId} (${year})`);
}
exports.updateYearlyStep = functions.pubsub
  .schedule("0 0 1 1 *") // 00:00 JST ngày 1/1
  .timeZone("Asia/Tokyo")
  .onRun(async () => {
    try {
      console.log("📊 Bắt đầu cập nhật yearlyStep cho tất cả users");

      const usersSnap = await db.collection("users").get();
      const year = new Date().getFullYear();

      for (const userDoc of usersSnap.docs) {
        await updateYearlyStepForUser(userDoc.id, year);
      }

      console.log("🎉 Hoàn tất cập nhật yearlyStep");
      return null;
    } catch (error) {
      console.error("❌ Lỗi update yearlyStep:", error);
      return null;
    }
  });
exports.onUserCreateInitYearlyStep = functions.auth
  .user()
  .onCreate(async (user) => {
    try {
      const userId = user.uid;
      const year = new Date().getFullYear();

      console.log(`👤 Init yearlyStep cho user mới: ${userId}`);

      // đảm bảo users/{uid} tồn tại
      await db.collection("users").doc(userId).set(
        {
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );

      await updateYearlyStepForUser(userId, year);

      return null;
    } catch (error) {
      console.error("❌ Lỗi init yearlyStep:", error);
      return null;
    }
  });
exports.initUserStatsOnCreate = functions.firestore
  .document("users/{userId}")
  .onCreate(async (snap, context) => {
    const userRef = snap.ref;

    await userRef.update({
      maxDistance: 0.0,
      maxStreak: 0,
      maxTempStreak: 0,
      community: 0,
      individual: 0,
    });

    console.log(`✅ Init stats for user ${context.params.userId}`);
  });

exports.migrateWeeklyToHistorySteps = functions.auth
  .user()
  .onCreate(async (user) => {
    const uid = user.uid;
    const userRef = db.collection("users").doc(uid);

    const doc = await userRef.get();
    if (!doc.exists) return;

    const weeklySteps = doc.get("weeklySteps") || [];

    const historySteps = weeklySteps.map((item) => ({
      date: item.date,
      label: item.label,
      steps: item.steps,
    }));

    await userRef.update({
      historySteps,
    });

    console.log(`✅ historySteps initialized for user ${uid}`);
  });
exports.resetCheckWeatherToday = functions.pubsub
  .schedule("0 0 * * *") // 0:00 mỗi ngày
  .timeZone("Asia/Tokyo")
  .onRun(async () => {
    try {
      console.log("🌤 Reset checkWeatherToday cho toàn bộ user");

      const snapshot = await db.collection("users").get();

      const batchSize = 500;
      let batch = db.batch();
      let count = 0;

      for (const doc of snapshot.docs) {
        batch.update(doc.ref, {
          checkWeatherToday: false,
        });

        count++;

        if (count % batchSize === 0) {
          await batch.commit();
          batch = db.batch();
        }
      }

      if (count % batchSize !== 0) {
        await batch.commit();
      }

      console.log("✅ Reset checkWeatherToday hoàn tất");
      return null;
    } catch (error) {
      console.error("❌ Lỗi reset checkWeatherToday:", error);
      return null;
    }
  });
