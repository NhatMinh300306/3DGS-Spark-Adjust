import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('dist/data/redandblack-pages');
const RESOLUTIONS = ['res8', 'res4', 'res2', 'res1'];
const FRAMES_PER_CHUNK = {
  res8: 15,
  res4: 10,
  res2: 5,
  res1: 3,
};

const manifestPath = path.join(DATA_DIR, 'manifest.json');
const existingManifest = fs.existsSync(manifestPath)
  ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  : null;

const manifest = {
  name: 'Redandblack Chunked 3DGS',
  fps: 30,
  defaultResolution: 'res8',
  resolutions: {},
};

function loadSourceFrames(res, resDir) {
  const spzFiles = fs
    .readdirSync(resDir)
    .filter((name) => /\.spz$/i.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  if (spzFiles.length) {
    return spzFiles.map((name) => ({
      name,
      data: fs.readFileSync(path.join(resDir, name)),
    }));
  }

  // Nếu đã xóa .spz rời, tự tách lại frame từ manifest.json + chunk_*.bin hiện có
  const prevChunks = existingManifest?.resolutions?.[res]?.chunks || [];
  const extracted = [];
  for (const chunk of prevChunks) {
    const chunkPath = path.join(DATA_DIR, chunk.url);
    if (!fs.existsSync(chunkPath)) {
      throw new Error(`Thiếu file chunk cũ: ${chunkPath}`);
    }
    const raw = fs.readFileSync(chunkPath);
    for (const f of chunk.frames || []) {
      extracted.push({
        name: f.name,
        data: Buffer.from(raw.subarray(f.offset, f.offset + f.length)),
      });
    }
  }
  return extracted;
}

for (const res of RESOLUTIONS) {
  const resDir = path.join(DATA_DIR, res);
  if (!fs.existsSync(resDir)) continue;

  const sourceFrames = loadSourceFrames(res, resDir);
  if (!sourceFrames.length) continue;

  // Xóa các file chunk_*.bin cũ trước khi ghi bộ chunk mới
  for (const name of fs.readdirSync(resDir)) {
    if (/^chunk_\d+\.bin$/i.test(name)) {
      fs.unlinkSync(path.join(resDir, name));
    }
  }

  const perChunk = FRAMES_PER_CHUNK[res] ?? 15;
  const chunks = [];

  for (let start = 0; start < sourceFrames.length; start += perChunk) {
    const batch = sourceFrames.slice(start, start + perChunk);
    const chunkIndex = Math.floor(start / perChunk);
    const chunkName = `chunk_${String(chunkIndex).padStart(3, '0')}.bin`;
    const chunkPath = path.join(resDir, chunkName);

    const buffers = [];
    const frames = [];
    let offset = 0;

    for (const item of batch) {
      buffers.push(item.data);
      frames.push({
        name: item.name,
        offset,
        length: item.data.byteLength,
      });
      offset += item.data.byteLength;
    }

    fs.writeFileSync(chunkPath, Buffer.concat(buffers));
    chunks.push({
      url: `${res}/${chunkName}`,
      frames,
    });

    console.log(
      `[${res}] Đã tạo ${chunkName}: ${batch.length} frame (${(offset / 1024).toFixed(1)} KB)`,
    );
  }

  manifest.resolutions[res] = { chunks };
}

if (!Object.keys(manifest.resolutions).length) {
  throw new Error(`Không tìm thấy file .spz hoặc chunk cũ nào trong ${DATA_DIR}`);
}

fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
console.log(`Hoàn tất -> ${manifestPath}`);