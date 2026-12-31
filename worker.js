import { DurableObject } from 'cloudflare:workers';

/**
 * Cloudflare Worker + Built-in SQLite Durable Object (MetaStudioDB)
 *
 * Features:
 * 1. /api/gemini : Fast, keyless Gemini AI proxy (0.8s response with gemini-3.1-flash-lite)
 * 2. Admin-only Student Registration & Authentication (/api/auth/*, /api/admin/*)
 * 3. Real-time Student Record Cloud Persistence & Teacher Inspection (/api/student/records, /api/admin/students/*)
 */

const DEFAULT_MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest'
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders
    }
  });
}

async function sha256Hex(input) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function normalizeUserId(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

function getBearerToken(request) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

function summarizeStudentData(data) {
  const mistakes = Array.isArray(data?.mistakes) ? data.mistakes : [];
  const grades = Array.isArray(data?.grades) ? data.grades : [];
  const sessions = Array.isArray(data?.thinkingData?.sessions) ? data.thinkingData.sessions : [];
  const insights = Array.isArray(data?.thinkingData?.insights) ? data.thinkingData.insights : [];
  const curiosities = Array.isArray(data?.futureData?.curiosities) ? data.futureData.curiosities : [];
  const researchNotes = Array.isArray(data?.futureData?.researchNotes) ? data.futureData.researchNotes : [];

  const summarizedCnt = mistakes.filter(
    (m) => (m?.myReason && String(m.myReason).trim()) || (m?.mySummary && String(m.mySummary).trim())
  ).length;

  let totalTasks = 0;
  let doneTasks = 0;
  let totalFocusMinutes = 0;
  const dailyMap = data?.planner?.daily || {};
  for (const dayKey of Object.keys(dailyMap)) {
    const d = dailyMap[dayKey];
    const tasks = Array.isArray(d?.tasks) ? d.tasks : [];
    totalTasks += tasks.length;
    doneTasks += tasks.filter((t) => t?.done).length;
    totalFocusMinutes += Number(d?.focusMinutes || 0);
  }

  return {
    mistakesCount: mistakes.length,
    summarizedCount: summarizedCnt,
    gradesCount: grades.length,
    debatesCount: sessions.length,
    insightsCount: insights.length,
    curiositiesCount: curiosities.length,
    researchCount: researchNotes.length,
    totalTasks,
    doneTasks,
    totalFocusMinutes,
    futureCore: data?.futureData?.core || '',
    futureFusion: data?.futureData?.fusion || ''
  };
}

// ============================================================================
// SQLite Durable Object: MetaStudioDB
// ============================================================================
export class MetaStudioDB extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.initTables();
  }

  initTables() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS admin_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS students (
        id TEXT PRIMARY KEY,
        display_id TEXT NOT NULL,
        name TEXT NOT NULL,
        grade TEXT NOT NULL DEFAULT '고1',
        pw_hash TEXT NOT NULL,
        memo TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        last_login_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS student_records (
        student_id TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        edge_colo TEXT NOT NULL,
        status INTEGER NOT NULL,
        model TEXT NOT NULL,
        ms INTEGER NOT NULL,
        err_msg TEXT NOT NULL DEFAULT ''
      );
    `);
  }

  recordTelemetry(edgeColo, status, model, ms, errMsg = '') {
    try {
      this.sql.exec(
        'INSERT INTO ai_telemetry (ts, edge_colo, status, model, ms, err_msg) VALUES (?, ?, ?, ?, ?, ?)',
        Date.now(),
        String(edgeColo || 'UNKNOWN'),
        Number(status || 0),
        String(model || ''),
        Number(ms || 0),
        String(errMsg || '').slice(0, 240)
      );
      this.sql.exec(
        'DELETE FROM ai_telemetry WHERE id NOT IN (SELECT id FROM ai_telemetry ORDER BY id DESC LIMIT 20)'
      );
    } catch {}
  }

  getConfig(key) {
    const rows = this.sql.exec('SELECT value FROM admin_config WHERE key = ?', key).toArray();
    return rows.length ? rows[0].value : null;
  }

  setConfig(key, value) {
    this.sql.exec(
      'INSERT INTO admin_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      String(value)
    );
  }

  isAdminInitialized(env) {
    if (env.ADMIN_PASSWORD && String(env.ADMIN_PASSWORD).trim()) return true;
    return Boolean(this.getConfig('admin_pw_hash'));
  }

  async verifyAdminCredentials(adminId, password, env) {
    const expectedId = normalizeUserId(env.ADMIN_ID || this.getConfig('admin_id') || 'admin');
    if (normalizeUserId(adminId || 'admin') !== expectedId) {
      return false;
    }
    if (env.ADMIN_PASSWORD && String(env.ADMIN_PASSWORD).trim()) {
      return password === String(env.ADMIN_PASSWORD).trim();
    }
    const storedHash = this.getConfig('admin_pw_hash');
    if (!storedHash) return false;
    const inputHash = await sha256Hex(`ms_admin_salt_${password}`);
    return storedHash === inputHash;
  }

  createSession(role, userId, ttlMs = 1000 * 60 * 60 * 24 * 14) {
    const now = Date.now();
    this.sql.exec('DELETE FROM sessions WHERE expires_at < ?', now);
    const token = `${role}_${crypto.randomUUID().replace(/-/g, '')}${crypto.randomUUID().replace(/-/g, '')}`;
    this.sql.exec(
      'INSERT INTO sessions (token, role, user_id, expires_at) VALUES (?, ?, ?, ?)',
      token,
      role,
      userId,
      now + ttlMs
    );
    return token;
  }

  verifySession(token, expectedRole = null) {
    if (!token) return null;
    const rows = this.sql
      .exec('SELECT token, role, user_id, expires_at FROM sessions WHERE token = ?', token)
      .toArray();
    if (!rows.length) return null;
    const sess = rows[0];
    if (sess.expires_at < Date.now()) {
      this.sql.exec('DELETE FROM sessions WHERE token = ?', token);
      return null;
    }
    if (expectedRole && sess.role !== expectedRole) return null;
    return sess;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (path === '/api/gemini') {
      return handleGeminiApi(request, this.env, this);
    }

    try {
      // 1. Auth Status (check whether initial teacher/admin setup is needed)
      if (path === '/api/auth/status' && method === 'GET') {
        const adminInitialized = this.isAdminInitialized(this.env);
        const adminId = this.env.ADMIN_ID || this.getConfig('admin_id') || 'admin';
        const token = getBearerToken(request);
        const sess = this.verifySession(token);
        let profile = null;

        if (sess?.role === 'admin') {
          profile = { role: 'admin', id: sess.user_id, name: '관리자 선생님' };
        } else if (sess?.role === 'student') {
          const rows = this.sql
            .exec('SELECT id, display_id, name, grade, active FROM students WHERE id = ?', sess.user_id)
            .toArray();
          if (rows.length && rows[0].active) {
            profile = {
              role: 'student',
              id: rows[0].id,
              displayId: rows[0].display_id,
              name: rows[0].name,
              grade: rows[0].grade
            };
          }
        }

        return jsonResponse({ ok: true, adminInitialized, adminId, session: profile });
      }

      // 2. First-time Admin Setup (only works once when no admin password exists yet)
      if (path === '/api/admin/setup' && method === 'POST') {
        if (this.isAdminInitialized(this.env)) {
          return jsonResponse({ ok: false, error: '이미 관리자 계정이 설정되어 있습니다. 관리자 로그인을 이용해 주세요.' }, 403);
        }
        const body = await request.json();
        const adminId = normalizeUserId(body.adminId || 'admin');
        const password = String(body.password || '');
        if (adminId.length < 2) {
          return jsonResponse({ ok: false, error: '관리자 아이디는 2자 이상 입력해 주세요.' }, 400);
        }
        if (password.length < 4) {
          return jsonResponse({ ok: false, error: '관리자 비밀번호는 4자 이상 입력해 주세요.' }, 400);
        }
        const pwHash = await sha256Hex(`ms_admin_salt_${password}`);
        this.setConfig('admin_id', adminId);
        this.setConfig('admin_pw_hash', pwHash);
        const token = this.createSession('admin', adminId);
        return jsonResponse({
          ok: true,
          token,
          admin: { id: adminId, name: '관리자 선생님', role: 'admin' }
        });
      }

      // 3. Admin Login
      if (path === '/api/admin/login' && method === 'POST') {
        if (!this.isAdminInitialized(this.env)) {
          return jsonResponse({ ok: false, needsSetup: true, error: '먼저 최초 관리자 계정 설정을 완료해 주세요.' }, 400);
        }
        const body = await request.json();
        const adminId = normalizeUserId(body.adminId || 'admin');
        const password = String(body.password || '');
        const valid = await this.verifyAdminCredentials(adminId, password, this.env);
        if (!valid) {
          return jsonResponse({ ok: false, error: '관리자 아이디 또는 비밀번호가 올바르지 않습니다.' }, 401);
        }
        const token = this.createSession('admin', adminId);
        return jsonResponse({
          ok: true,
          token,
          admin: { id: adminId, name: '관리자 선생님', role: 'admin' }
        });
      }

      // 4. Admin Password Change
      if (path === '/api/admin/password' && method === 'POST') {
        const sess = this.verifySession(getBearerToken(request), 'admin');
        if (!sess) return jsonResponse({ ok: false, error: '관리자 인증이 필요합니다.' }, 401);
        const body = await request.json();
        const newPw = String(body.newPassword || '');
        if (newPw.length < 4) {
          return jsonResponse({ ok: false, error: '새 비밀번호는 4자 이상이어야 합니다.' }, 400);
        }
        const pwHash = await sha256Hex(`ms_admin_salt_${newPw}`);
        this.setConfig('admin_pw_hash', pwHash);
        if (body.newAdminId && normalizeUserId(body.newAdminId).length >= 2) {
          this.setConfig('admin_id', normalizeUserId(body.newAdminId));
        }
        return jsonResponse({ ok: true });
      }

      // 5. Student Login (ONLY admin-registered active accounts allowed)
      if (path === '/api/auth/login' && method === 'POST') {
        const body = await request.json();
        const rawId = String(body.id || '').trim();
        const uid = normalizeUserId(rawId);
        const password = String(body.password || '');

        if (!uid || !password) {
          return jsonResponse({ ok: false, error: '아이디와 비밀번호를 모두 입력해 주세요.' }, 400);
        }

        // Also allow admin to log in directly from the main login form if credentials match admin!
        if (this.isAdminInitialized(this.env) && (await this.verifyAdminCredentials(uid, password, this.env))) {
          const adminToken = this.createSession('admin', uid);
          return jsonResponse({
            ok: true,
            isAdmin: true,
            token: adminToken,
            admin: { id: uid, name: '관리자 선생님', role: 'admin' }
          });
        }

        const rows = this.sql
          .exec('SELECT id, display_id, name, grade, pw_hash, active FROM students WHERE id = ?', uid)
          .toArray();
        if (!rows.length) {
          return jsonResponse(
            { ok: false, error: '관리자(선생님)에게 등록되지 않은 아이디입니다. 선생님께 계정 발급을 요청해 주세요.' },
            401
          );
        }

        const student = rows[0];
        if (!student.active) {
          return jsonResponse({ ok: false, error: '현재 비활성화된 학생 계정입니다. 선생님께 문의해 주세요.' }, 403);
        }

        const pwHash = await sha256Hex(`ms_student_salt_${password}`);
        if (student.pw_hash !== pwHash) {
          return jsonResponse({ ok: false, error: '비밀번호가 일치하지 않습니다. 다시 확인해 주세요.' }, 401);
        }

        const now = Date.now();
        this.sql.exec('UPDATE students SET last_login_at = ? WHERE id = ?', now, uid);
        const token = this.createSession('student', uid);

        const recRows = this.sql
          .exec('SELECT data_json, updated_at FROM student_records WHERE student_id = ?', uid)
          .toArray();
        let records = null;
        if (recRows.length) {
          try {
            records = JSON.parse(recRows[0].data_json);
          } catch {
            records = null;
          }
        }

        return jsonResponse({
          ok: true,
          token,
          student: {
            id: student.id,
            displayId: student.display_id,
            name: student.name,
            grade: student.grade,
            role: 'student'
          },
          records
        });
      }

      // 6. Logout
      if (path === '/api/auth/logout' && method === 'POST') {
        const token = getBearerToken(request);
        if (token) {
          this.sql.exec('DELETE FROM sessions WHERE token = ?', token);
        }
        return jsonResponse({ ok: true });
      }

      // 7. Student Fetch/Save Own Records
      if (path === '/api/student/records') {
        const sess = this.verifySession(getBearerToken(request));
        if (!sess) return jsonResponse({ ok: false, error: '로그인이 만료되었습니다. 다시 로그인해 주세요.' }, 401);

        const targetStudentId =
          sess.role === 'admin'
            ? normalizeUserId(url.searchParams.get('studentId') || '')
            : sess.user_id;

        if (!targetStudentId) {
          return jsonResponse({ ok: false, error: '학생 ID가 필요합니다.' }, 400);
        }

        if (method === 'GET') {
          const rows = this.sql
            .exec('SELECT data_json, updated_at FROM student_records WHERE student_id = ?', targetStudentId)
            .toArray();
          if (!rows.length) {
            return jsonResponse({ ok: true, records: null, updatedAt: 0 });
          }
          let parsed = null;
          try {
            parsed = JSON.parse(rows[0].data_json);
          } catch {}
          return jsonResponse({ ok: true, records: parsed, updatedAt: rows[0].updated_at });
        }

        if (method === 'PUT' || method === 'POST') {
          const body = await request.json();
          const updatedAt = Date.now();
          const payloadObj = {
            mistakes: Array.isArray(body.mistakes) ? body.mistakes : [],
            grades: Array.isArray(body.grades) ? body.grades : [],
            planner: body.planner || {},
            futureData: body.futureData || {},
            thinkingData: body.thinkingData || {},
            teacherFeedback: body.teacherFeedback || '',
            updatedAt
          };

          // Preserve existing teacherFeedback if student saves
          if (sess.role === 'student') {
            const existingRows = this.sql
              .exec('SELECT data_json FROM student_records WHERE student_id = ?', targetStudentId)
              .toArray();
            if (existingRows.length) {
              try {
                const prev = JSON.parse(existingRows[0].data_json);
                if (prev?.teacherFeedback && !body.teacherFeedback) {
                  payloadObj.teacherFeedback = prev.teacherFeedback;
                }
              } catch {}
            }
          }

          this.sql.exec(
            `INSERT INTO student_records (student_id, data_json, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(student_id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`,
            targetStudentId,
            JSON.stringify(payloadObj),
            updatedAt
          );
          return jsonResponse({ ok: true, updatedAt });
        }
      }

      // ======================================================================
      // ADMIN ROUTES (Manage Students & View All Student Records)
      // ======================================================================
      if (path.startsWith('/api/admin/')) {
        const sess = this.verifySession(getBearerToken(request), 'admin');
        if (!sess) {
          return jsonResponse({ ok: false, error: '관리자 권한이 필요합니다. 다시 로그인해 주세요.' }, 401);
        }

        // List all students + summary KPIs
        if (path === '/api/admin/students' && method === 'GET') {
          const students = this.sql
            .exec(
              'SELECT id, display_id, name, grade, memo, active, created_at, last_login_at FROM students ORDER BY created_at DESC'
            )
            .toArray();

          const recordsRows = this.sql
            .exec('SELECT student_id, data_json, updated_at FROM student_records')
            .toArray();
          const recMap = new Map();
          for (const r of recordsRows) {
            let parsed = null;
            try {
              parsed = JSON.parse(r.data_json);
            } catch {}
            recMap.set(r.student_id, {
              updatedAt: r.updated_at,
              summary: summarizeStudentData(parsed),
              teacherFeedback: parsed?.teacherFeedback || ''
            });
          }

          const list = students.map((s) => {
            const recInfo = recMap.get(s.id);
            return {
              id: s.id,
              displayId: s.display_id,
              name: s.name,
              grade: s.grade,
              memo: s.memo,
              active: Boolean(s.active),
              createdAt: s.created_at,
              lastLoginAt: s.last_login_at,
              updatedAt: recInfo?.updatedAt || 0,
              teacherFeedback: recInfo?.teacherFeedback || '',
              summary: recInfo?.summary || summarizeStudentData(null)
            };
          });

          return jsonResponse({ ok: true, students: list });
        }

        // Create new student account
        if (path === '/api/admin/students' && method === 'POST') {
          const body = await request.json();
          const rawId = String(body.id || '').trim();
          const uid = normalizeUserId(rawId);
          const name = String(body.name || '').trim();
          const grade = String(body.grade || '고1').trim();
          const password = String(body.password || '').trim();
          const memo = String(body.memo || '').trim();

          if (uid.length < 2) {
            return jsonResponse({ ok: false, error: '학생 아이디는 2자 이상 입력해 주세요.' }, 400);
          }
          if (!name) {
            return jsonResponse({ ok: false, error: '학생 이름을 입력해 주세요.' }, 400);
          }
          if (password.length < 4) {
            return jsonResponse({ ok: false, error: '초기 비밀번호는 4자 이상 입력해 주세요.' }, 400);
          }

          const exists = this.sql.exec('SELECT id FROM students WHERE id = ?', uid).toArray();
          if (exists.length) {
            return jsonResponse({ ok: false, error: '이미 등록된 학생 아이디입니다.' }, 409);
          }

          const pwHash = await sha256Hex(`ms_student_salt_${password}`);
          const now = Date.now();
          this.sql.exec(
            `INSERT INTO students (id, display_id, name, grade, pw_hash, memo, active, created_at, last_login_at)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, 0)`,
            uid,
            rawId,
            name,
            grade,
            pwHash,
            memo,
            now
          );

          return jsonResponse({
            ok: true,
            student: {
              id: uid,
              displayId: rawId,
              name,
              grade,
              memo,
              active: true,
              createdAt: now,
              lastLoginAt: 0
            }
          });
        }

        // Single student detail / update / delete: /api/admin/students/:id
        const matchStudent = path.match(/^\/api\/admin\/students\/([^/]+)$/);
        if (matchStudent) {
          const targetId = normalizeUserId(decodeURIComponent(matchStudent[1]));

          if (method === 'GET') {
            const sRows = this.sql
              .exec(
                'SELECT id, display_id, name, grade, memo, active, created_at, last_login_at FROM students WHERE id = ?',
                targetId
              )
              .toArray();
            if (!sRows.length) {
              return jsonResponse({ ok: false, error: '해당 학생을 찾을 수 없습니다.' }, 404);
            }
            const recRows = this.sql
              .exec('SELECT data_json, updated_at FROM student_records WHERE student_id = ?', targetId)
              .toArray();
            let records = null;
            let updatedAt = 0;
            if (recRows.length) {
              updatedAt = recRows[0].updated_at;
              try {
                records = JSON.parse(recRows[0].data_json);
              } catch {}
            }
            return jsonResponse({
              ok: true,
              student: {
                id: sRows[0].id,
                displayId: sRows[0].display_id,
                name: sRows[0].name,
                grade: sRows[0].grade,
                memo: sRows[0].memo,
                active: Boolean(sRows[0].active),
                createdAt: sRows[0].created_at,
                lastLoginAt: sRows[0].last_login_at,
                updatedAt
              },
              records
            });
          }

          if (method === 'PATCH') {
            const body = await request.json();
            const sRows = this.sql.exec('SELECT * FROM students WHERE id = ?', targetId).toArray();
            if (!sRows.length) {
              return jsonResponse({ ok: false, error: '해당 학생을 찾을 수 없습니다.' }, 404);
            }
            const cur = sRows[0];
            const nextName = body.name !== undefined ? String(body.name).trim() || cur.name : cur.name;
            const nextGrade = body.grade !== undefined ? String(body.grade).trim() || cur.grade : cur.grade;
            const nextMemo = body.memo !== undefined ? String(body.memo).trim() : cur.memo;
            const nextActive = body.active !== undefined ? (body.active ? 1 : 0) : cur.active;
            let nextPwHash = cur.pw_hash;

            if (body.password && String(body.password).trim()) {
              if (String(body.password).trim().length < 4) {
                return jsonResponse({ ok: false, error: '비밀번호는 4자 이상이어야 합니다.' }, 400);
              }
              nextPwHash = await sha256Hex(`ms_student_salt_${String(body.password).trim()}`);
            }

            this.sql.exec(
              'UPDATE students SET name = ?, grade = ?, memo = ?, active = ?, pw_hash = ? WHERE id = ?',
              nextName,
              nextGrade,
              nextMemo,
              nextActive,
              nextPwHash,
              targetId
            );

            // Optional teacher feedback update inside student_records
            if (body.teacherFeedback !== undefined) {
              const recRows = this.sql
                .exec('SELECT data_json FROM student_records WHERE student_id = ?', targetId)
                .toArray();
              let recObj = { mistakes: [], grades: [], planner: {}, futureData: {}, thinkingData: {} };
              if (recRows.length) {
                try {
                  recObj = { ...recObj, ...JSON.parse(recRows[0].data_json) };
                } catch {}
              }
              recObj.teacherFeedback = String(body.teacherFeedback || '').trim();
              recObj.updatedAt = Date.now();
              this.sql.exec(
                `INSERT INTO student_records (student_id, data_json, updated_at)
                 VALUES (?, ?, ?)
                 ON CONFLICT(student_id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`,
                targetId,
                JSON.stringify(recObj),
                recObj.updatedAt
              );
            }

            return jsonResponse({ ok: true });
          }

          if (method === 'DELETE') {
            this.sql.exec('DELETE FROM students WHERE id = ?', targetId);
            this.sql.exec('DELETE FROM student_records WHERE student_id = ?', targetId);
            this.sql.exec("DELETE FROM sessions WHERE role = 'student' AND user_id = ?", targetId);
            return jsonResponse({ ok: true });
          }
        }
      }

      return jsonResponse({ ok: false, error: 'Not found' }, 404);
    } catch (err) {
      return jsonResponse({ ok: false, error: err?.message || 'Internal server error' }, 500);
    }
  }
}

// ============================================================================
// Gemini Proxy Handler (/api/gemini) — Staggered Hedged Multi-Model Racing
// ============================================================================
function adaptPayloadForModel(rawPayload, model) {
  if (!rawPayload || typeof rawPayload !== 'object') return rawPayload;
  // gemini-3.5-flash-lite can stall 30s+ when strict uppercase responseSchema is attached;
  // stripping responseSchema while keeping responseMimeType: "application/json" returns in ~1.2s.
  if (
    (model.includes('3.5') || model === 'gemini-flash-lite-latest') &&
    rawPayload.generationConfig?.responseSchema
  ) {
    const schemaProps = rawPayload.generationConfig.responseSchema.properties || {};
    const keysHint = Object.keys(schemaProps).join(', ');
    const cloned = structuredClone(rawPayload);
    delete cloned.generationConfig.responseSchema;
    if (keysHint && Array.isArray(cloned.contents) && cloned.contents.length > 0) {
      const lastContent = cloned.contents[cloned.contents.length - 1];
      if (Array.isArray(lastContent?.parts) && lastContent.parts[0]?.text) {
        lastContent.parts[0].text += `\n\n[필수 JSON 키: ${keysHint}]`;
      }
    }
    return cloned;
  }
  return rawPayload;
}

async function callSingleGeminiModel({ model, apiKey, payload, signal }) {
  const upstreamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const adaptedPayload = adaptPayloadForModel(payload, model);

  const res = await fetch(upstreamUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(adaptedPayload),
    signal
  });

  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }

  // Verify response actually contains candidate parts before declaring victory
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const err = new Error('Invalid upstream JSON');
    err.status = 502;
    err.body = text;
    throw err;
  }

  const parts = parsed?.candidates?.[0]?.content?.parts;
  const hasText = Array.isArray(parts) && parts.some((p) => typeof p?.text === 'string' && p.text.trim().length > 0);
  if (!hasText) {
    const err = new Error('Empty candidate text');
    err.status = 502;
    err.body = text;
    throw err;
  }

  return { model, text };
}

async function runHedgedGeminiRace(models, apiKey, payload) {
  const controllers = models.map(() => new AbortController());
  const timers = [];
  let settled = false;

  const hasImage = Array.isArray(payload?.contents) &&
    payload.contents.some((c) => Array.isArray(c?.parts) && c.parts.some((p) => p?.inlineData));
  const schemaPropCount = Object.keys(payload?.generationConfig?.responseSchema?.properties || {}).length;
  const isHeavyPayload = hasImage || schemaPropCount >= 8;
  const hedgeDelayMs = isHeavyPayload ? 5500 : 2200;
  const hardTimeoutMs = isHeavyPayload ? 24000 : 12000;

  const cleanup = () => {
    settled = true;
    for (const t of timers) clearTimeout(t);
    for (const c of controllers) {
      try { c.abort(); } catch {}
    }
  };

  return new Promise((resolve, reject) => {
    let pending = models.length;
    let lastErr = null;
    let nextToLaunch = 0;

    const launchNext = () => {
      if (settled || nextToLaunch >= models.length) return;
      const idx = nextToLaunch++;
      const model = models[idx];
      const ctrl = controllers[idx];

      const hardTimer = setTimeout(() => {
        try { ctrl.abort(); } catch {}
      }, hardTimeoutMs);
      timers.push(hardTimer);

      callSingleGeminiModel({ model, apiKey, payload, signal: ctrl.signal })
        .then((winner) => {
          if (settled) return;
          cleanup();
          resolve(winner);
        })
        .catch((err) => {
          if (settled) return;
          lastErr = err;
          pending -= 1;

          if (err?.status === 401 || err?.status === 403) {
            cleanup();
            reject(err);
            return;
          }

          if (nextToLaunch < models.length) {
            launchNext();
          } else if (pending <= 0) {
            cleanup();
            reject(lastErr || new Error('All models failed'));
          }
        });
    };

    launchNext();

    for (let i = 1; i < models.length; i++) {
      const hedgeTimer = setTimeout(() => {
        if (!settled && nextToLaunch <= i) {
          launchNext();
        }
      }, i * hedgeDelayMs);
      timers.push(hedgeTimer);
    }
  });
}

async function handleGeminiApi(request, env, dbInstance = null) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const edgeColo = request.headers.get('X-Edge-Colo') || request.cf?.colo || 'UNKNOWN';
  const apiKey = (env.GEMINI_API_KEY || '').trim();

  if (request.method === 'GET') {
    const url = new URL(request.url);
    let relayTrace = null;
    if (url.searchParams.get('trace') === '1') {
      try {
        const tr = await fetch('https://www.cloudflare.com/cdn-cgi/trace');
        const txt = await tr.text();
        relayTrace = Object.fromEntries(
          txt
            .trim()
            .split('\n')
            .map((line) => line.split('='))
            .filter((kv) => kv.length === 2)
        );
      } catch {}
    }

    let recentCalls = [];
    if (dbInstance?.sql) {
      try {
        recentCalls = dbInstance.sql
          .exec('SELECT id, ts, edge_colo, status, model, ms, err_msg FROM ai_telemetry ORDER BY id DESC LIMIT 15')
          .toArray();
      } catch {}
    }

    return jsonResponse(
      {
        ok: Boolean(apiKey),
        configured: Boolean(apiKey),
        edgeColo,
        relayColo: relayTrace?.colo || undefined,
        relayLoc: relayTrace?.loc || undefined,
        models: DEFAULT_MODELS,
        recentCalls,
        message: apiKey
          ? 'Cloudflare Worker GEMINI_API_KEY is configured (US Relay active).'
          : 'GEMINI_API_KEY secret/variable is missing in Cloudflare Worker settings.'
      },
      apiKey ? 200 : 503
    );
  }

  if (request.method !== 'POST') {
    return jsonResponse({ error: { code: 405, message: 'Method not allowed' } }, 405);
  }

  if (!apiKey) {
    if (dbInstance) dbInstance.recordTelemetry(edgeColo, 503, 'NONE', 0, 'MISSING_SERVER_API_KEY');
    return jsonResponse(
      {
        error: {
          code: 503,
          status: 'MISSING_SERVER_API_KEY',
          message: 'Cloudflare 환경 변수(Variables and Secrets)에 GEMINI_API_KEY가 아직 설정되지 않았습니다.'
        }
      },
      503
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: { code: 400, message: 'Invalid JSON request body.' } }, 400);
  }

  const payload = body && body.payload ? body.payload : body;
  const requestedModel =
    body && typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null;

  const modelsToTry = requestedModel
    ? [requestedModel, ...DEFAULT_MODELS.filter((m) => m !== requestedModel)]
    : DEFAULT_MODELS;

  const t0 = Date.now();
  let lastErr = null;
  for (let wave = 0; wave < 2; wave++) {
    try {
      const winner = await runHedgedGeminiRace(modelsToTry, apiKey, payload);
      const elapsed = Date.now() - t0;
      if (dbInstance) dbInstance.recordTelemetry(edgeColo, 200, winner.model, elapsed, '');
      return new Response(winner.text, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Gemini-Model': winner.model,
          'X-Edge-Colo': edgeColo,
          ...CORS_HEADERS
        }
      });
    } catch (err) {
      lastErr = err;
      if (err?.status === 401 || err?.status === 403) break;
      if (wave === 0) {
        await new Promise((r) => setTimeout(r, 450));
      }
    }
  }

  const elapsed = Date.now() - t0;
  const status = lastErr?.status || 502;
  let upstreamMsg = lastErr?.message || 'Gemini upstream call failed';
  if (lastErr?.body) {
    try {
      const parsedErr = JSON.parse(lastErr.body);
      if (parsedErr?.error?.message) upstreamMsg = parsedErr.error.message;
    } catch {}
  }
  if (dbInstance) dbInstance.recordTelemetry(edgeColo, status, 'FAILED', elapsed, upstreamMsg);

  return new Response(
    lastErr?.body || JSON.stringify({ error: { code: status, message: upstreamMsg } }),
    {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
    }
  );
}

// ============================================================================
// Worker Fetch Entrypoint
// ============================================================================
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Route ALL /api/* (including /api/gemini!) through the US-resident Durable Object
    // so Korean ISP traffic landing on Cloudflare HKG (Hong Kong) never hits Google's HKG geo-block.
    if (url.pathname.startsWith('/api/')) {
      if (!env.STUDIO_DB) {
        if (url.pathname === '/api/gemini') {
          return handleGeminiApi(request, env, null);
        }
        return jsonResponse({ ok: false, error: 'STUDIO_DB Durable Object binding is not configured.' }, 500);
      }
      const headers = new Headers(request.headers);
      headers.set('X-Edge-Colo', request.cf?.colo || 'UNKNOWN');
      const forwardedReq = new Request(request, { headers });
      const id = env.STUDIO_DB.idFromName('global-metastudio-db');
      const stub = env.STUDIO_DB.get(id, { locationHint: 'wnam' });
      return stub.fetch(forwardedReq);
    }

    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      const ct = assetRes.headers.get('Content-Type') || '';
      if (url.pathname === '/' || url.pathname.endsWith('.html') || ct.includes('text/html')) {
        const freshHeaders = new Headers(assetRes.headers);
        freshHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        return new Response(assetRes.body, {
          status: assetRes.status,
          statusText: assetRes.statusText,
          headers: freshHeaders
        });
      }
      return assetRes;
    }

    return new Response('Static assets binding not configured.', { status: 404 });
  }
};
