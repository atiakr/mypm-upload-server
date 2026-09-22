import 'dotenv/config';

import crypto from 'crypto';
import express, { NextFunction, Request, Response } from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';

// ===== 설정 (환경변수) =====
const PORT = parseInt(process.env.PORT || '9000', 10);
// 다운로드/미리보기 URL을 만들 때 사용하는 외부 공개 주소 (반드시 https 권장)
const PUBLIC_BASE_URL = (
  process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`
).replace(/\/+$/, '');
// 업로드 페이지(봇)의 origin — CORS 허용 대상
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || 'https://files.mypm.kr';
// 파일 저장 디렉토리 (컨테이너에서는 볼륨 마운트)
const DATA_DIR = path.resolve(process.env.DATA_DIR || 'data');
// 업로드 경로 시크릿 — 설정 시 업로드 엔드포인트가 /mypm/upload/<시크릿> 이 된다
const UPLOAD_SECRET = (process.env.UPLOAD_SECRET || '').trim();
// 최대 파일 크기(바이트), 0이면 무제한
const MAX_FILE_SIZE = parseInt(process.env.MAX_FILE_SIZE || '0', 10);
// 파일 보관 일수, 0이면 영구 보관
const FILE_TTL_DAYS = parseInt(process.env.FILE_TTL_DAYS || '0', 10);
// 저장 파일명 방식: 'token'(랜덤, 기본) | 'original'(원본 파일명 그대로, sanitize 후)
const STORE_FILENAME =
  (process.env.STORE_FILENAME || 'token').trim().toLowerCase() === 'original'
    ? 'original'
    : 'token';

fs.mkdirSync(DATA_DIR, { recursive: true });

// ===== 파일 메타 (DB 없이 사이드카 JSON으로 보존 — 재시작에도 안전) =====
interface FileMeta {
  token: string;
  name: string; // 원본 파일명 (UTF-8)
  type: string; // MIME 타입
  size: number;
  storedName: string; // DATA_DIR 기준 상대 경로 (계층 저장 시 <guildId>/<channelId>/<token>.ext)
  uploadedAt: string; // ISO 8601
  deleteKey?: string; // 삭제 키 — deleteUrl에 포함되며 이 값이 일치해야 삭제 허용
  guildId?: string; // 업로드 출처 길드 ID (봇이 전달, 선택)
  channelId?: string; // 업로드 출처 채널 ID (봇이 전달, 선택)
}

const metaPath = (token: string) => path.join(DATA_DIR, `${token}.meta.json`);

function saveMeta(meta: FileMeta): void {
  fs.writeFileSync(metaPath(meta.token), JSON.stringify(meta), 'utf8');
}

function loadMeta(token: string): FileMeta | null {
  // 토큰은 base64url 문자만 허용 (경로 조작 방지)
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath(token), 'utf8')) as FileMeta;
  } catch {
    return null;
  }
}

// busboy가 latin1로 잘못 해석한 UTF-8 파일명 복원 (한글 파일명 대응)
function decodeOriginalName(name: string): string {
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('�') ? name : decoded;
}

// 확장자는 알파벳/숫자 10자 이내만 유지 (저장 파일명 안전화)
function safeExt(originalName: string): string {
  const ext = path.extname(originalName);
  return /^\.[A-Za-z0-9]{1,10}$/.test(ext) ? ext.toLowerCase() : '';
}

// 경로 세그먼트(길드/채널 ID) 안전화 — 영숫자만 허용 (경로 조작·유니코드 방지)
function safeSegment(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z0-9]{1,20}$/.test(v) ? v : null;
}

// 원본 파일명 안전화 — basename만, 경로 구분자·제어문자·선행 점 제거, 길이 제한
function sanitizeStoredName(name: string): string {
  const base = path
    .basename(name)
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f<>:"/\\|?*]/g, '') // 위험/예약 문자 제거
    .replace(/^\.+/, '') // 선행 점(숨김/상대경로) 제거
    .trim();
  return (base || 'file').slice(0, 180);
}

// req.body에서 길드/채널 세그먼트를 뽑아 상대 저장 디렉토리를 결정 (없으면 평면)
function resolveRelDir(req: Request): string {
  const g = safeSegment((req.body as Record<string, unknown>)?.guildId);
  const c = safeSegment((req.body as Record<string, unknown>)?.channelId);
  return g && c ? path.join(g, c) : '';
}

// ===== 업로드 저장소 =====
const storage = multer.diskStorage({
  destination: (req, _file, cb) => {
    // guildId/channelId는 file 파트보다 먼저 전송되어야 여기서 읽힌다
    const relDir = resolveRelDir(req as Request);
    (req as Request & { relDir: string }).relDir = relDir;
    const absDir = path.join(DATA_DIR, relDir);
    fs.mkdir(absDir, { recursive: true }, (err) => cb(err, absDir));
  },
  filename: (req, file, cb) => {
    const token = crypto.randomBytes(12).toString('base64url');
    (req as Request & { fileToken: string }).fileToken = token;
    const ext = safeExt(file.originalname);

    if (STORE_FILENAME === 'original') {
      const relDir = (req as Request & { relDir: string }).relDir || '';
      const dir = path.join(DATA_DIR, relDir);
      const clean = sanitizeStoredName(decodeOriginalName(file.originalname));
      // 같은 폴더 내 이름 충돌 시 토큰 일부를 확장자 앞에 붙여 유일성 보장
      let candidate = clean;
      if (fs.existsSync(path.join(dir, candidate))) {
        const cExt = path.extname(clean);
        candidate = `${clean.slice(0, clean.length - cExt.length)}-${token.slice(0, 6)}${cExt}`;
      }
      cb(null, candidate);
      return;
    }

    cb(null, token + ext);
  },
});

const upload = multer({
  storage,
  limits: MAX_FILE_SIZE > 0 ? { fileSize: MAX_FILE_SIZE } : undefined,
});

// ===== 앱 =====
const app = express();
app.disable('x-powered-by');

// CORS — 업로드 엔드포인트는 봇 업로드 페이지(브라우저)에서 직접 호출된다
app.use('/mypm/upload', (req: Request, res: Response, next: NextFunction) => {
  res.set('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.set('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

// ===== 업로드 =====
const uploadPath = UPLOAD_SECRET ? `/mypm/upload/${UPLOAD_SECRET}` : '/mypm/upload';

app.post(uploadPath, (req: Request, res: Response) => {
  upload.single('file')(req, res, (err: unknown) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({
          ok: false,
          error: `파일 용량이 너무 큽니다. (최대 ${humanFileSize(MAX_FILE_SIZE)})`,
        });
        return;
      }
      console.error('업로드 오류:', err);
      res.status(500).json({ ok: false, error: '업로드 처리 중 오류가 발생했습니다.' });
      return;
    }

    const file = req.file;
    if (!file) {
      res.status(400).json({ ok: false, error: '파일이 없습니다.' });
      return;
    }

    try {
      const token = (req as Request & { fileToken: string }).fileToken;
      const name = decodeOriginalName(file.originalname);
      // file.path(절대경로)를 DATA_DIR 기준 상대경로로 — 평면/계층 모두 자동 처리
      const storedName = path.relative(DATA_DIR, file.path);
      const guildId = safeSegment((req.body as Record<string, unknown>)?.guildId);
      const channelId = safeSegment((req.body as Record<string, unknown>)?.channelId);
      // 삭제 키는 토큰과 별개로 발급해, 다운로드 링크만 아는 사람은 삭제할 수 없게 한다
      const deleteKey = crypto.randomBytes(16).toString('base64url');
      const meta: FileMeta = {
        token,
        name,
        type: file.mimetype || 'application/octet-stream',
        size: file.size,
        storedName,
        uploadedAt: new Date().toISOString(),
        deleteKey,
        ...(guildId ? { guildId } : {}),
        ...(channelId ? { channelId } : {}),
      };
      saveMeta(meta);

      const isImage = meta.type.startsWith('image/');
      res.json({
        ok: true,
        downloadUrl: `${PUBLIC_BASE_URL}/mypm/download/${token}`,
        fileName: name,
        size: file.size,
        previewUrl: isImage ? `${PUBLIC_BASE_URL}/mypm/preview/${token}` : undefined,
        deleteUrl: `${PUBLIC_BASE_URL}/mypm/delete/${token}/${deleteKey}`,
      });
      console.log(`[업로드] ${name} (${humanFileSize(file.size)}) -> ${token}`);
    } catch (error) {
      console.error('업로드 메타 저장 오류:', error);
      fs.unlink(file.path, () => {});
      res.status(500).json({ ok: false, error: '업로드 처리 중 오류가 발생했습니다.' });
    }
  });
});

// 시크릿이 설정된 경우, 시크릿 없는 /mypm/upload 호출은 안내 없이 404 (경로 노출 방지)

// storedName(상대경로)을 DATA_DIR 내부로 한정해 절대경로로 변환 (경로 이탈 방어)
function resolveStored(storedName: string): string | null {
  const root = path.resolve(DATA_DIR);
  const resolved = path.resolve(root, storedName);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

// 파일 삭제 후 비게 된 <guildId>/<channelId> 폴더를 DATA_DIR 위쪽으로 정리 (best-effort)
function removeEmptyDirs(dir: string): void {
  const root = path.resolve(DATA_DIR);
  let cur = path.resolve(dir);
  while (cur !== root && cur.startsWith(root + path.sep)) {
    try {
      fs.rmdirSync(cur); // 비어있지 않으면 예외 → 중단
    } catch {
      break;
    }
    cur = path.dirname(cur);
  }
}

// 파일 본체 + 메타를 함께 제거 (본체가 이미 없어도 메타는 지운다)
function removeStoredFile(meta: FileMeta): void {
  const stored = resolveStored(meta.storedName);
  if (stored) {
    try {
      fs.unlinkSync(stored);
    } catch {
      // 파일이 이미 없어도 메타는 계속 삭제
    }
    removeEmptyDirs(path.dirname(stored));
  }
  fs.unlinkSync(metaPath(meta.token));
}

// ===== 삭제 =====
// 봇이 디스코드 카드의 삭제 버튼 처리 중 서버 간 호출한다.
// 업로드 응답의 deleteUrl에 담긴 파일별 삭제 키가 일치해야 한다.
app.delete('/mypm/delete/:token/:key', (req: Request, res: Response) => {
  const meta = loadMeta(String(req.params.token));
  if (!meta) {
    // 이미 지워졌거나 없는 파일 — 호출 측은 삭제 완료로 간주해도 된다
    res.status(404).json({ ok: false, error: '파일을 찾을 수 없습니다.' });
    return;
  }
  const given = Buffer.from(String(req.params.key));
  const expected = Buffer.from(meta.deleteKey || '');
  if (
    !meta.deleteKey ||
    given.length !== expected.length ||
    !crypto.timingSafeEqual(given, expected)
  ) {
    res.status(403).json({ ok: false, error: '삭제 권한이 없습니다.' });
    return;
  }
  try {
    removeStoredFile(meta);
    console.log(`[삭제] ${meta.name} (${meta.token})`);
    res.json({ ok: true });
  } catch (error) {
    console.error('삭제 오류:', error);
    res.status(500).json({ ok: false, error: '삭제 처리 중 오류가 발생했습니다.' });
  }
});

// ===== 다운로드 =====
app.get('/mypm/download/:token', (req: Request, res: Response) => {
  const meta = loadMeta(String(req.params.token));
  const filePath = meta ? resolveStored(meta.storedName) : null;
  if (!meta || !filePath || !fs.existsSync(filePath)) {
    res
      .status(410)
      .type('html')
      .send(renderMessagePage('파일을 찾을 수 없어요', '만료되었거나 삭제된 파일입니다.'));
    return;
  }
  // res.download이 RFC 5987(filename*) 형식으로 한글 파일명을 처리한다
  res.download(filePath, meta.name);
});

// ===== 미리보기 (이미지 인라인) =====
app.get('/mypm/preview/:token', (req: Request, res: Response) => {
  const meta = loadMeta(String(req.params.token));
  const filePath = meta ? resolveStored(meta.storedName) : null;
  if (!meta || !filePath || !meta.type.startsWith('image/') || !fs.existsSync(filePath)) {
    res.sendStatus(404);
    return;
  }
  res.type(meta.type);
  res.sendFile(filePath);
});

// ===== 헬스체크 =====
app.get(['/health', '/mypm/health'], (_req: Request, res: Response) => {
  res.json({ status: 'ok' });
});

// ===== 보관 기간 만료 파일 정리 =====
function cleanupExpiredFiles(): void {
  if (FILE_TTL_DAYS <= 0) return;
  const cutoff = Date.now() - FILE_TTL_DAYS * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const entry of fs.readdirSync(DATA_DIR)) {
    if (!entry.endsWith('.meta.json')) continue;
    try {
      const meta = JSON.parse(
        fs.readFileSync(path.join(DATA_DIR, entry), 'utf8'),
      ) as FileMeta;
      if (new Date(meta.uploadedAt).getTime() < cutoff) {
        removeStoredFile(meta);
        removed++;
      }
    } catch {
      // 손상된 메타는 건너뜀
    }
  }
  if (removed > 0) console.log(`[정리] 만료 파일 ${removed}건 삭제`);
}
setInterval(cleanupExpiredFiles, 60 * 60 * 1000);
cleanupExpiredFiles();

// ===== 유틸 =====
function humanFileSize(bytes: number): string {
  if (bytes <= 0) return '0B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)}${units[i]}`;
}

function renderMessagePage(title: string, message: string): string {
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{min-height:100vh;display:flex;align-items:center;justify-content:center;margin:0;
background:#F9FAFB;color:#191F28;font-family:-apple-system,BlinkMacSystemFont,system-ui,'Segoe UI',sans-serif;padding:24px}
.card{max-width:400px;text-align:center}.card h1{margin:0 0 10px;font-size:22px}
.card p{margin:0;color:#8B95A1;font-size:15px;line-height:1.6}</style></head>
<body><div class="card"><h1>${title}</h1><p>${message}</p></div></body></html>`;
}

app.listen(PORT, () => {
  console.log(`MyPM 업로드 서버 시작: 포트 ${PORT}`);
  console.log(`- 업로드: POST ${PUBLIC_BASE_URL}${uploadPath}`);
  console.log(`- 저장 위치: ${DATA_DIR}`);
  console.log(`- CORS 허용: ${ALLOWED_ORIGIN}`);
  console.log(`- 최대 용량: ${MAX_FILE_SIZE > 0 ? humanFileSize(MAX_FILE_SIZE) : '무제한'}`);
  console.log(`- 보관 기간: ${FILE_TTL_DAYS > 0 ? `${FILE_TTL_DAYS}일` : '영구'}`);
});
