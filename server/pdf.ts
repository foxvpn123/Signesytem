import fs from 'node:fs';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { PNG } from 'pngjs';
import {
  getPrivateDir,
  sha256Buffer,
  type PdfTemplateRecord,
  type SignatureBoxConfig,
} from './shared.ts';

export class TemplateConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateConfigError';
  }
}

export function validatePngSignatureBuffer(buf: Buffer): { valid: boolean; reason?: string } {
  if (!buf || buf.length < 100) {
    return { valid: false, reason: 'Signature image is empty or too small.' };
  }
  if (buf.length > 512 * 1024) {
    return { valid: false, reason: 'Signature image exceeds 512KB limit.' };
  }
  // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < magic.length; i++) {
    if (buf[i] !== magic[i]) {
      return { valid: false, reason: 'Invalid PNG signature format.' };
    }
  }
  try {
    const parsed = PNG.sync.read(buf);
    if (parsed.width < 20 || parsed.height < 10) {
      return { valid: false, reason: 'Signature canvas dimensions are too small.' };
    }
    let nonTransparentPixels = 0;
    for (let i = 3; i < parsed.data.length; i += 4) {
      if (parsed.data[i] > 20) {
        nonTransparentPixels++;
        if (nonTransparentPixels >= 15) break;
      }
    }
    if (nonTransparentPixels < 15) {
      return { valid: false, reason: 'Signature appears blank.' };
    }
    return { valid: true };
  } catch {
    return { valid: false, reason: 'Corrupted PNG signature data.' };
  }
}

export function resolvePrivateFilePath(
  subDir: 'templates' | 'signatures' | 'generated',
  filename: string
): string {
  const baseDir = getPrivateDir(subDir);
  const resolved = path.resolve(baseDir, filename);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Path traversal blocked.');
  }
  return resolved;
}

export function loadVerifiedTemplateBytes(template: PdfTemplateRecord): Buffer {
  if (!template || !template.file_path) {
    throw new TemplateConfigError('Official PDF template is not configured.');
  }
  const fullPath = resolvePrivateFilePath('templates', template.file_path);
  if (!fs.existsSync(fullPath)) {
    throw new TemplateConfigError(
      `Official PDF template file missing (${template.template_id} v${template.version}). Never substituting generated layout.`
    );
  }
  const bytes = fs.readFileSync(fullPath);
  const actualChecksum = sha256Buffer(bytes);
  if (actualChecksum !== template.checksum_sha256) {
    throw new TemplateConfigError(
      `Template checksum verification failed for ${template.template_id} v${template.version}.`
    );
  }
  return bytes;
}

/**
 * Converts browser top-left normalized box [0..1] into PDF page coordinates (origin bottom-left),
 * accounting for CropBox offset and page rotation (0, 90, 180, 270).
 */
export function normalizedBoxToPdfRect(params: {
  box: SignatureBoxConfig;
  cropBox: { x: number; y: number; width: number; height: number };
  rotationAngle: number;
}): { x: number; y: number; width: number; height: number; rotateDegrees: number } {
  const { box, cropBox, rotationAngle } = params;
  const rot = ((rotationAngle % 360) + 360) % 360;

  if (rot === 90) {
    const w = box.normHeight * cropBox.width;
    const h = box.normWidth * cropBox.height;
    const x = cropBox.x + box.normY * cropBox.width;
    const y = cropBox.y + box.normX * cropBox.height;
    return { x, y, width: w, height: h, rotateDegrees: 90 };
  }
  if (rot === 180) {
    const w = box.normWidth * cropBox.width;
    const h = box.normHeight * cropBox.height;
    const x = cropBox.x + (1 - box.normX - box.normWidth) * cropBox.width;
    const y = cropBox.y + box.normY * cropBox.height;
    return { x, y, width: w, height: h, rotateDegrees: 180 };
  }
  if (rot === 270) {
    const w = box.normHeight * cropBox.width;
    const h = box.normWidth * cropBox.height;
    const x = cropBox.x + (1 - box.normY - box.normHeight) * cropBox.width;
    const y = cropBox.y + (1 - box.normX - box.normWidth) * cropBox.height;
    return { x, y, width: w, height: h, rotateDegrees: 270 };
  }

  // Standard 0-degree rotation
  const width = box.normWidth * cropBox.width;
  const height = box.normHeight * cropBox.height;
  const x = cropBox.x + box.normX * cropBox.width;
  const y = cropBox.y + (1 - box.normY - box.normHeight) * cropBox.height;
  return { x, y, width, height, rotateDegrees: 0 };
}

export async function generateSignatureCardPdfFromBytes(params: {
  templateBytes: Buffer;
  principalBox: SignatureBoxConfig;
  spouseBox: SignatureBoxConfig;
  principalPng?: Buffer | null;
  spousePng?: Buffer | null;
}): Promise<{ pdfBuffer: Buffer; checksumSha256: string }> {
  const pdfDoc = await PDFDocument.load(params.templateBytes);
  const pages = pdfDoc.getPages();
  if (pages.length === 0) {
    throw new TemplateConfigError('Official PDF template contains zero pages.');
  }

  const page = pages[0];
  const cropBox = page.getCropBox();
  const rotationAngle = page.getRotation().angle;

  const drawContainedPng = async (pngBytes: Buffer, box: SignatureBoxConfig) => {
    const embedded = await pdfDoc.embedPng(pngBytes);
    const rect = normalizedBoxToPdfRect({ box, cropBox, rotationAngle });
    const imgSize = embedded.scale(1);
    const scale = Math.min(rect.width / imgSize.width, rect.height / imgSize.height);
    const drawW = imgSize.width * scale;
    const drawH = imgSize.height * scale;
    const drawX = rect.x + (rect.width - drawW) / 2;
    const drawY = rect.y + (rect.height - drawH) / 2;

    page.drawImage(embedded, {
      x: drawX,
      y: drawY,
      width: drawW,
      height: drawH,
    });
  };

  if (params.principalPng) {
    await drawContainedPng(params.principalPng, params.principalBox);
  }
  if (params.spousePng) {
    await drawContainedPng(params.spousePng, params.spouseBox);
  }

  // Save without modifying original page geometry, fonts, Sinhala text, or adding footers/watermarks.
  const outBytes = Buffer.from(await pdfDoc.save({ useObjectStreams: false }));
  const checksumSha256 = sha256Buffer(outBytes);
  return { pdfBuffer: outBytes, checksumSha256 };
}

export async function generateSignatureCardPdf(params: {
  template: PdfTemplateRecord;
  principalPng?: Buffer | null;
  spousePng?: Buffer | null;
}): Promise<{ pdfBuffer: Buffer; checksumSha256: string }> {
  const templateBytes = loadVerifiedTemplateBytes(params.template);
  const principalBox: SignatureBoxConfig = JSON.parse(params.template.principal_box_json);
  const spouseBox: SignatureBoxConfig = JSON.parse(params.template.spouse_box_json);
  return generateSignatureCardPdfFromBytes({
    templateBytes,
    principalBox,
    spouseBox,
    principalPng: params.principalPng,
    spousePng: params.spousePng,
  });
}

export function createSyntheticSampleSignaturePng(label: 'principal' | 'spouse'): Buffer {
  const width = 420;
  const height = 120;
  const png = new PNG({ width, height, colorType: 6 });

  // Transparent background (all zeros)
  png.data.fill(0);

  // Draw a crisp dark navy-black cursive-like stroke wave without touching edges
  const strokePoints: Array<[number, number]> = [];
  for (let t = 0; t <= 360; t++) {
    const x = Math.round(30 + (t / 360) * 350);
    const phase = label === 'principal' ? 0.045 : 0.06;
    const amp = label === 'principal' ? 22 : 18;
    const y = Math.round(
      62 +
        Math.sin(t * phase) * amp +
        Math.cos(t * 0.11) * 9 +
        (t > 240 ? (t - 240) * 0.05 : 0)
    );
    strokePoints.push([x, y]);
  }

  for (let i = 1; i < strokePoints.length; i++) {
    const [x0, y0] = strokePoints[i - 1];
    const [x1, y1] = strokePoints[i];
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    for (let s = 0; s <= steps; s++) {
      const px = Math.round(x0 + ((x1 - x0) * s) / steps);
      const py = Math.round(y0 + ((y1 - y0) * s) / steps);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const xx = px + dx;
          const yy = py + dy;
          if (xx >= 0 && xx < width && yy >= 0 && yy < height) {
            const idx = (yy * width + xx) * 4;
            png.data[idx] = 17;
            png.data[idx + 1] = 24;
            png.data[idx + 2] = 39;
            png.data[idx + 3] = 255;
          }
        }
      }
    }
  }

  return PNG.sync.write(png);
}
