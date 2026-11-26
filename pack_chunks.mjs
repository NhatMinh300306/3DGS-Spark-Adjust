import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('dist/data/redandblack-pages');
const RESOLUTIONS = ['res8', 'res4', 'res2', 'res1'];
const FRAMES_PER_CHUNK = 15; // 30 frame chia làm 2 chunk (mỗi chunk 0.5s ở 30fps)

const manifest = {
  name: 'Redandblack Chunked 3DGS',
  fps: 30,
  defaultResolution: 'res8',
  resolutions: {},
};

for (const res of RESOLUTIONS) {
  const resDir = path.join(DATA_DIR, res);
  if (!fs.existsSync(resDir)) continue;

  const files = fs
    .readdirSync(resDir)
    .filter((name) => /\.spz$/i.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  if (!files.length) continue;

  const chunks = [];
  for (let start = 0; start < files.length; start += FRAMES_PER_CHUNK) {
    const batch = files.slice(start, start + FRAMES_PER_CHUNK);
    const chunkName = `chunk_${String(Math.floor(start / FRAMES_PER_CHUNK)).padStart(3, '0')}.bin`;
    const chunkPath = path.join(resDir, chunkName);

    const buffers = [];
    const frames = [];
    let offset = 0;

    for (const fileName of batch) {
      const buf = fs.readFileSync(path.join(resDir, fileName));
      buffers.push(buf);
      frames.push({
        name: fileName,
        offset,
        length: buf.byteLength,
      });
      offset += buf.byteLength;
    }

    fs.writeFileSync(chunkPath, Buffer.concat(buffers));
    chunks.push({
      url: `${res}/${chunkName}`,
      frames,
    });

    console.log(`[${res}] Đã tạo ${chunkName}: ${batch.length} frame (${(offset / 1024).toFixed(1)} KB)`);
  }

  manifest.resolutions[res] = { chunks };
}

const manifestPath = path.join(DATA_DIR, 'manifest.json');
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
console.log(`Hoàn tất -> ${manifestPath}`);