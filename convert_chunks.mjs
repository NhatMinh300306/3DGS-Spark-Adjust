import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DATA_DIR = path.resolve('dist/data/redandblack-pages');
const manifestPath = path.join(DATA_DIR, 'manifest.json');

if (!fs.existsSync(manifestPath)) {
  throw new Error(`Không tìm thấy manifest tại: ${manifestPath}`);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const tmpOut = path.join(DATA_DIR, '_tmp_out.splat');
let tmpIn = '';

try {
  for (const [res, def] of Object.entries(manifest.resolutions || {})) {
    for (const chunk of def.chunks || []) {
      const chunkPath = path.join(DATA_DIR, chunk.url);
      if (!fs.existsSync(chunkPath)) continue;

      const rawChunk = fs.readFileSync(chunkPath);
      const outBuffers = [];
      const newFrames = [];
      let newOffset = 0;

      for (const f of chunk.frames) {
        const inExt = path.extname(f.name) || '.spz';
        tmpIn = path.join(DATA_DIR, `_tmp_in${inExt}`);

        const frameSlice = rawChunk.subarray(f.offset, f.offset + f.length);
        fs.writeFileSync(tmpIn, frameSlice);

        execFileSync('splat-transform', [`"${tmpIn}"`, `"${tmpOut}"`], {
          shell: true,
          stdio: 'pipe',
        });

        const splatBuf = fs.readFileSync(tmpOut);
        outBuffers.push(splatBuf);
        newFrames.push({
          name: f.name.replace(/\.(spz|ply|ksplat|sog|splat)$/i, '.splat'),
          offset: newOffset,
          length: splatBuf.byteLength,
        });
        newOffset += splatBuf.byteLength;
      }

      fs.writeFileSync(chunkPath, Buffer.concat(outBuffers));
      chunk.frames = newFrames;
      console.log(
        `[${res}] Đã cập nhật ${chunk.url}: ${newFrames.length} frame (${(newOffset / 1024).toFixed(1)} KB)`,
      );
    }
  }

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  console.log(`Hoàn tất cập nhật -> ${manifestPath}`);
} finally {
  if (tmpIn && fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
  if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
}