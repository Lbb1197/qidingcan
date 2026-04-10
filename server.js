const express = require("express");
const mysql = require("mysql2/promise");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 80);
const DOC_ID = "singleton";
const INITIAL_ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "123456";
const DAY_LABELS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
const MEAL_ORDER = ["breakfast", "lunch", "dinner"];

const app = express();
app.use(express.json({ limit: "1mb" }));

function pad(value) {
  return String(value).padStart(2, "0");
}

function parseISODate(value) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function toISODate(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function addDays(date, amount) {
  const copy = new Date(date);
  copy.setDate(copy.getDate() + amount);
  return copy;
}

function getWeekStart(date) {
  const copy = new Date(date);
  const day = copy.getDay();
  const offset = day === 0 ? -6 : 1 - day;
  copy.setDate(copy.getDate() + offset);
  return copy;
}

function getMealKey(date, mealId) {
  return `${date}|${mealId}`;
}

function normalizeMealRecord(rawValue) {
  if (!rawValue) {
    return null;
  }
  if (typeof rawValue === "object") {
    return {
      selected: Boolean(rawValue.selected),
      takeaway: Boolean(rawValue.takeaway),
    };
  }
  return {
    selected: Boolean(rawValue),
    takeaway: false,
  };
}

function mealSupportsTakeaway(day, mealId) {
  return !(day.label === "星期六" && (mealId === "breakfast" || mealId === "lunch"));
}

function createDefaultWeek(startDateValue) {
  const startDate = parseISODate(startDateValue);
  const days = Array.from({ length: 6 }, (_, index) => {
    const currentDate = addDays(startDate, index);
    const isWeekendSpecial = index === 5;
    return {
      date: toISODate(currentDate),
      label: DAY_LABELS[currentDate.getDay()],
      note: isWeekendSpecial ? "周末特别" : "",
      meals: {
        breakfast: isWeekendSpecial,
        lunch: isWeekendSpecial,
        dinner: index >= 1 && index <= 4,
      },
    };
  });

  return {
    key: startDateValue,
    startDate: startDateValue,
    endDate: toISODate(addDays(startDate, 5)),
    task: {
      publishedAt: "",
      deadlineAt: "",
    },
    days,
    orders: {},
  };
}

function createDefaultSharedState() {
  const weekKey = toISODate(getWeekStart(new Date()));
  return {
    version: 1,
    employees: [],
    activeWeekKey: weekKey,
    weeks: {
      [weekKey]: createDefaultWeek(weekKey),
    },
  };
}

function ensureWeek(sharedState, weekKey) {
  if (!sharedState.weeks[weekKey]) {
    sharedState.weeks[weekKey] = createDefaultWeek(weekKey);
  }
  return sharedState.weeks[weekKey];
}

function normalizeSharedState(candidate) {
  const baseState = createDefaultSharedState();
  const source = candidate && typeof candidate === "object" ? candidate : {};
  const nextState = {
    ...baseState,
    ...source,
    weeks: {},
  };

  nextState.employees = Array.isArray(source.employees)
    ? Array.from(new Set(source.employees.map((name) => String(name).trim()).filter(Boolean)))
    : baseState.employees;

  const sourceWeeks = source.weeks && typeof source.weeks === "object" ? source.weeks : {};
  Object.keys(sourceWeeks).forEach((weekKey) => {
    const incomingWeek = sourceWeeks[weekKey];
    if (!incomingWeek || typeof incomingWeek !== "object") {
      return;
    }

    const defaultWeek = createDefaultWeek(weekKey);
    const normalizedDays = Array.isArray(incomingWeek.days) ? incomingWeek.days : defaultWeek.days;
    const normalizedOrders = {};

    if (incomingWeek.orders && typeof incomingWeek.orders === "object") {
      Object.keys(incomingWeek.orders).forEach((employeeName) => {
        const records = incomingWeek.orders[employeeName];
        if (!records || typeof records !== "object") {
          return;
        }

        const normalizedRecords = {};
        Object.keys(records).forEach((mealKey) => {
          const record = normalizeMealRecord(records[mealKey]);
          if (record?.selected) {
            normalizedRecords[mealKey] = record;
          }
        });

        if (Object.keys(normalizedRecords).length) {
          normalizedOrders[employeeName] = normalizedRecords;
        }
      });
    }

    nextState.weeks[weekKey] = {
      ...defaultWeek,
      ...incomingWeek,
      task: {
        ...defaultWeek.task,
        ...(incomingWeek.task || {}),
      },
      days: defaultWeek.days.map((day, index) => {
        const incomingDay = normalizedDays[index] || {};
        return {
          ...day,
          ...incomingDay,
          meals: {
            ...day.meals,
            ...(incomingDay.meals || {}),
          },
        };
      }),
      orders: normalizedOrders,
    };
  });

  if (!nextState.weeks[nextState.activeWeekKey]) {
    nextState.weeks[nextState.activeWeekKey] = createDefaultWeek(nextState.activeWeekKey);
  }

  return nextState;
}

function hashPassword(password) {
  return crypto.createHash("sha256").update(String(password)).digest("hex");
}

function createDefaultDocument() {
  return {
    version: 1,
    adminPasswordHash: hashPassword(INITIAL_ADMIN_PASSWORD),
    adminVerifiedOpenids: [],
    employeeBindings: {},
    sharedState: createDefaultSharedState(),
  };
}

function getMysqlConfig() {
  const address = process.env.MYSQL_ADDRESS || process.env.DB_HOST || "127.0.0.1:3306";
  const [host, portText] = address.split(":");
  return {
    host,
    port: Number(portText || 3306),
    user: process.env.MYSQL_USERNAME || process.env.DB_USER || "root",
    password: process.env.MYSQL_PASSWORD || process.env.DB_PASSWORD || "",
    database: process.env.MYSQL_DATABASE || process.env.DB_NAME || "wxcloudrun_db",
    charset: "utf8mb4",
  };
}

const pool = mysql.createPool({
  ...getMysqlConfig(),
  waitForConnections: true,
  connectionLimit: 10,
  maxIdle: 10,
  idleTimeout: 60000,
});

let schemaReady = false;

async function ensureSchema() {
  if (schemaReady) {
    return;
  }

  await pool.execute(`
    CREATE TABLE IF NOT EXISTS meal_app_meta (
      id VARCHAR(64) PRIMARY KEY,
      data_json LONGTEXT NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  schemaReady = true;
}

async function getDocument() {
  await ensureSchema();
  const [rows] = await pool.execute("SELECT data_json FROM meal_app_meta WHERE id = ? LIMIT 1", [DOC_ID]);

  if (!rows.length) {
    const nextDocument = createDefaultDocument();
    await saveDocument(nextDocument);
    return nextDocument;
  }

  let source = {};
  try {
    source = JSON.parse(rows[0].data_json);
  } catch (error) {
    source = {};
  }

  const nextDocument = {
    ...createDefaultDocument(),
    ...source,
    adminPasswordHash: source.adminPasswordHash || hashPassword(INITIAL_ADMIN_PASSWORD),
    adminVerifiedOpenids: Array.isArray(source.adminVerifiedOpenids) ? source.adminVerifiedOpenids : [],
    employeeBindings: source.employeeBindings && typeof source.employeeBindings === "object" ? source.employeeBindings : {},
    sharedState: normalizeSharedState(source.sharedState),
  };

  return nextDocument;
}

async function saveDocument(document) {
  await ensureSchema();
  const nextDocument = {
    ...document,
    sharedState: normalizeSharedState(document.sharedState),
  };

  const validEmployees = new Set(nextDocument.sharedState.employees);
  const nextBindings = {};
  Object.keys(nextDocument.employeeBindings || {}).forEach((name) => {
    if (validEmployees.has(name)) {
      nextBindings[name] = nextDocument.employeeBindings[name];
    }
  });
  nextDocument.employeeBindings = nextBindings;

  await pool.execute(
    "REPLACE INTO meal_app_meta (id, data_json) VALUES (?, ?)",
    [DOC_ID, JSON.stringify(nextDocument)]
  );

  return nextDocument;
}

function getOpenid(req) {
  return req.headers["x-wx-openid"] || req.headers["X-WX-OPENID"] || "";
}

function isAdmin(document, openid) {
  return Array.isArray(document.adminVerifiedOpenids) && document.adminVerifiedOpenids.includes(openid);
}

function ensureAdminAuthorized(document, openid) {
  if (!openid || !isAdmin(document, openid)) {
    throw new Error("当前微信号没有管理员权限。");
  }
}

function ensureEmployeeBound(document, employeeName, openid) {
  const boundOpenid = document.employeeBindings?.[employeeName];
  if (!boundOpenid) {
    throw new Error("该姓名尚未绑定当前微信号，请先从员工入口登录。");
  }
  if (boundOpenid !== openid) {
    throw new Error("该姓名已绑定到其他微信号。");
  }
}

function isTaskActive(week) {
  if (!week.task?.publishedAt) {
    return false;
  }
  if (week.task.deadlineAt && new Date(week.task.deadlineAt).getTime() <= Date.now()) {
    return false;
  }
  return true;
}

function setMealSelected(sharedState, employeeName, weekKey, date, mealId, selected) {
  const week = ensureWeek(sharedState, weekKey);
  const day = week.days.find((item) => item.date === date);

  if (!day || !day.meals[mealId]) {
    throw new Error("当前餐次不存在。");
  }
  if (!isTaskActive(week)) {
    throw new Error("当前任务不可填写。");
  }

  week.orders[employeeName] = week.orders[employeeName] || {};
  const mealKey = getMealKey(date, mealId);
  const previousRecord = normalizeMealRecord(week.orders[employeeName][mealKey]);

  if (selected) {
    week.orders[employeeName][mealKey] = {
      selected: true,
      takeaway: previousRecord?.takeaway || false,
    };
  } else {
    delete week.orders[employeeName][mealKey];
    if (!Object.keys(week.orders[employeeName]).length) {
      delete week.orders[employeeName];
    }
  }
}

function setMealTakeaway(sharedState, employeeName, weekKey, date, mealId, takeaway) {
  const week = ensureWeek(sharedState, weekKey);
  const day = week.days.find((item) => item.date === date);

  if (!day || !day.meals[mealId]) {
    throw new Error("当前餐次不存在。");
  }
  if (!mealSupportsTakeaway(day, mealId)) {
    throw new Error("当前餐次不支持外带。");
  }
  if (!isTaskActive(week)) {
    throw new Error("当前任务不可填写。");
  }

  const mealKey = getMealKey(date, mealId);
  const previousRecord = normalizeMealRecord(week.orders?.[employeeName]?.[mealKey]);
  if (!previousRecord?.selected) {
    throw new Error("请先选择该餐次。");
  }

  week.orders[employeeName] = week.orders[employeeName] || {};
  week.orders[employeeName][mealKey] = {
    selected: true,
    takeaway: Boolean(takeaway),
  };
}

app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "meal-app-cloudrun",
  });
});

app.post("/api/meal-app", async (req, res) => {
  const openid = getOpenid(req);
  const action = req.body?.action;
  const payload = req.body?.payload || {};

  try {
    const document = await getDocument();

    if (action === "getState") {
      res.json({
        ok: true,
        sharedState: normalizeSharedState(document.sharedState),
      });
      return;
    }

    if (action === "getAdminStatus") {
      res.json({
        ok: true,
        isAdmin: isAdmin(document, openid),
        sharedState: normalizeSharedState(document.sharedState),
      });
      return;
    }

    if (action === "loginAdmin") {
      const password = String(payload.password || "");
      if (!password) {
        throw new Error("请输入管理员密码。");
      }

      if (hashPassword(password) !== document.adminPasswordHash) {
        throw new Error("管理员密码不正确。");
      }

      if (!openid) {
        throw new Error("未获取到当前微信身份，请在小程序内重试。");
      }

      const verifiedSet = new Set(document.adminVerifiedOpenids || []);
      verifiedSet.add(openid);
      document.adminVerifiedOpenids = Array.from(verifiedSet);
      const savedDocument = await saveDocument(document);
      res.json({
        ok: true,
        isAdmin: true,
        sharedState: savedDocument.sharedState,
      });
      return;
    }

    if (action === "saveState") {
      ensureAdminAuthorized(document, openid);
      document.sharedState = normalizeSharedState(payload.sharedState);
      const savedDocument = await saveDocument(document);
      res.json({
        ok: true,
        sharedState: savedDocument.sharedState,
      });
      return;
    }

    if (action === "claimEmployee") {
      const name = String(payload.name || "").trim();
      if (!name) {
        throw new Error("请输入姓名后再进入。");
      }

      const sharedState = normalizeSharedState(document.sharedState);
      if (!sharedState.employees.includes(name)) {
        throw new Error("该姓名不在员工名单中，请联系管理员先添加。");
      }
      if (!openid) {
        throw new Error("未获取到当前微信身份，请在小程序内重试。");
      }

      const boundOpenid = document.employeeBindings?.[name];
      if (boundOpenid && boundOpenid !== openid) {
        throw new Error("该姓名已绑定到其他微信号。");
      }

      document.employeeBindings = {
        ...(document.employeeBindings || {}),
        [name]: openid,
      };
      const savedDocument = await saveDocument(document);
      res.json({
        ok: true,
        sharedState: savedDocument.sharedState,
      });
      return;
    }

    if (action === "setMealSelected") {
      const employeeName = String(payload.employeeName || "").trim();
      ensureEmployeeBound(document, employeeName, openid);
      setMealSelected(
        document.sharedState,
        employeeName,
        String(payload.weekKey),
        String(payload.date),
        String(payload.mealId),
        Boolean(payload.selected)
      );
      const savedDocument = await saveDocument(document);
      res.json({
        ok: true,
        sharedState: savedDocument.sharedState,
      });
      return;
    }

    if (action === "setMealTakeaway") {
      const employeeName = String(payload.employeeName || "").trim();
      ensureEmployeeBound(document, employeeName, openid);
      setMealTakeaway(
        document.sharedState,
        employeeName,
        String(payload.weekKey),
        String(payload.date),
        String(payload.mealId),
        Boolean(payload.takeaway)
      );
      const savedDocument = await saveDocument(document);
      res.json({
        ok: true,
        sharedState: savedDocument.sharedState,
      });
      return;
    }

    throw new Error("不支持的操作类型。");
  } catch (error) {
    res.status(200).json({
      ok: false,
      message: error.message || "服务执行失败",
    });
  }
});

app.listen(PORT, () => {
  console.log(`meal-app-cloudrun listening on ${PORT}`);
});
