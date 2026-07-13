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

fs.mkdirSync(DATA_DIR, { recursive: true });

// ===== 파일 메타 (DB 없이 사이드카 JSON으로 보존 — 재시작에도 안전) =====
interface FileMeta {
  token: string;
  name: string; // 원본 파일명 (UTF-8)
  type: string; // MIME 타입
  size: number;
  storedName: string; // DATA_DIR 내 실제 파일명
  uploadedAt: string; // ISO 8601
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

// ===== 업로드 저장소 =====
const storage = multer.diskStorage({
  destination: DATA_DIR,
  filename: (req, file, cb) => {
    const token = crypto.randomBytes(12).toString('base64url');
    (req as Request & { fileToken: string }).fileToken = token;
    cb(null, token + safeExt(file.originalname));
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
      const meta: FileMeta = {
        token,
        name,
        type: file.mimetype || 'application/octet-stream',
        size: file.size,
        storedName: file.filename,
        uploadedAt: new Date().toISOString(),
      };
      saveMeta(meta);

      const isImage = meta.type.startsWith('image/');
      res.json({
        ok: true,
        downloadUrl: `${PUBLIC_BASE_URL}/mypm/download/${token}`,
        fileName: name,
        size: file.size,
        previewUrl: isImage ? `${PUBLIC_BASE_URL}/mypm/preview/${token}` : undefined,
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

// ===== 다운로드 =====
app.get('/mypm/download/:token', (req: Request, res: Response) => {
  const meta = loadMeta(String(req.params.token));
  const filePath = meta ? path.join(DATA_DIR, meta.storedName) : null;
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
  const filePath = meta ? path.join(DATA_DIR, meta.storedName) : null;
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
        fs.unlinkSync(path.join(DATA_DIR, meta.storedName));
        fs.unlinkSync(path.join(DATA_DIR, entry));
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
