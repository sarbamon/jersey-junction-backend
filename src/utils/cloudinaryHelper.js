const cloudinary = require('cloudinary').v2;

const getCloudinaryConfig = () => {
  const envCloud = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  const envKey = process.env.CLOUDINARY_API_KEY?.trim();
  const envSecret = process.env.CLOUDINARY_API_SECRET?.trim();

  // Never mix partial env vars with old fallback credentials
  const hasAnyEnv = Boolean(envCloud || envKey || envSecret);
  const cloud_name = hasAnyEnv ? envCloud : 'mcsohx4p';
  const api_key = hasAnyEnv ? envKey : '144468212154918';
  const api_secret = hasAnyEnv ? envSecret : 'vcJaB4mAbLNXFcoqeoZAOCyMJxk';

  return { cloud_name, api_key, api_secret, hasAnyEnv };
};

const configureCloudinary = () => {
  const { cloud_name, api_key, api_secret } = getCloudinaryConfig();

  if (
    cloud_name &&
    api_key &&
    api_secret &&
    cloud_name !== 'your_cloud_name' &&
    api_key !== 'your_api_key'
  ) {
    cloudinary.config({
      cloud_name,
      api_key,
      api_secret,
    });
    return true;
  }
  return false;
};

/**
 * Extracts Cloudinary public_id and resource_type from a secure_url.
 * Example:
 *   https://res.cloudinary.com/oti0yijz/image/upload/v1796802301/jerseyjunction_uploads/abc123.jpg
 *   -> { publicId: 'jerseyjunction_uploads/abc123', resourceType: 'image' }
 */
const extractCloudinaryInfo = (url) => {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed.includes('res.cloudinary.com')) return null;

  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.split('/').filter(Boolean);
    // Expected: [cloud_name, resource_type, 'upload', ...transformations?, v12345?, ...folder/file.ext]
    const uploadIdx = segments.indexOf('upload');
    if (uploadIdx === -1 || uploadIdx + 1 >= segments.length) return null;

    const resourceType = segments[uploadIdx - 1] || 'image';
    let afterUpload = segments.slice(uploadIdx + 1);

    // Find version segment (v followed by digits) if present; everything after it is the public_id
    const versionIdx = afterUpload.findIndex((seg) => /^v\d+$/.test(seg));
    if (versionIdx !== -1) {
      afterUpload = afterUpload.slice(versionIdx + 1);
    } else {
      // Skip transformation segments (e.g. w_500,c_fill) if no version segment
      while (afterUpload.length > 1 && (afterUpload[0].includes(',') || /^[a-z]{1,3}_/.test(afterUpload[0]))) {
        afterUpload.shift();
      }
    }

    if (afterUpload.length === 0) return null;

    const joined = afterUpload.join('/');
    // Remove file extension from the last segment
    const publicId = decodeURIComponent(joined.replace(/\.[^/.]+$/, ''));
    if (!publicId) return null;

    return {
      publicId,
      resourceType: ['image', 'video', 'raw'].includes(resourceType) ? resourceType : 'image',
    };
  } catch {
    return null;
  }
};

/**
 * Deletes one or more Cloudinary URLs from the configured Cloudinary bucket.
 * Fails gracefully so DB operations are never blocked.
 */
const deleteFromCloudinary = async (urls) => {
  const list = Array.isArray(urls) ? urls : [urls];
  const uniqueUrls = [...new Set(list.filter((u) => typeof u === 'string' && u.includes('res.cloudinary.com')))];
  if (uniqueUrls.length === 0) return { deleted: 0 };

  if (!configureCloudinary()) {
    return { deleted: 0 };
  }

  const results = await Promise.allSettled(
    uniqueUrls.map(async (url) => {
      const info = extractCloudinaryInfo(url);
      if (!info) return null;
      const res = await cloudinary.uploader.destroy(info.publicId, {
        resource_type: info.resourceType,
        invalidate: true,
      });
      return { publicId: info.publicId, result: res?.result };
    })
  );

  const deletedCount = results.filter(
    (r) => r.status === 'fulfilled' && r.value && r.value.result === 'ok'
  ).length;

  return { deleted: deletedCount, totalAttempted: uniqueUrls.length };
};

module.exports = {
  cloudinary,
  getCloudinaryConfig,
  configureCloudinary,
  extractCloudinaryInfo,
  deleteFromCloudinary,
};
