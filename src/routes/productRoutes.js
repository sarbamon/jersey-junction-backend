const express = require('express');
const mongoose = require('mongoose');
const Product = require('../models/Product');
const Category = require('../models/Category');
const Order = require('../models/Order');
const { protect, authorize, authorizePermission } = require('../middleware/auth');
const settingsRoutes = require('./settingsRoutes');
const { deleteFromCloudinary } = require('../utils/cloudinaryHelper');

const router = express.Router();

// In-memory product caches for instant 0ms responses
let cachedStorefrontProducts = null;
let cachedStorefrontTotal = 0;
let cachedStorefrontTime = 0;
const STOREFRONT_CACHE_TTL = 30 * 1000; // 30 seconds

let cachedAdminProducts = null;
let cachedAdminProductsTime = 0;
const ADMIN_CACHE_TTL = 30 * 1000; // 30 seconds

function invalidateProductCache() {
  cachedStorefrontProducts = null;
  cachedStorefrontTotal = 0;
  cachedAdminProducts = null;
  setTimeout(prewarmProducts, 100);
}

// Invalidate products cache whenever store settings change
if (typeof settingsRoutes.setOnSettingsUpdated === 'function') {
  settingsRoutes.setOnSettingsUpdated(() => {
    invalidateProductCache();
  });
}

// Helper to sanitize product document for output
const formatProduct = (p) => {
  const doc = p.toObject ? p.toObject() : p;
  const storeSettings = typeof settingsRoutes.readSettings === 'function' ? settingsRoutes.readSettings() : null;
  const globalCustomJerseyPrice = (typeof storeSettings?.customJerseyPrice === 'number' && storeSettings.customJerseyPrice >= 0)
    ? storeSettings.customJerseyPrice
    : 299;

  let custPrice = doc.customizationPrice;
  if (custPrice === undefined || custPrice === null || custPrice === 150 || (custPrice === 250 && globalCustomJerseyPrice !== 250)) {
    custPrice = globalCustomJerseyPrice;
  }

  const rawImage = String(doc.image || '').trim();
  const cleanImage = rawImage.includes('/uploads/img_') ? '' : rawImage;
  const cleanImages = Array.isArray(doc.images)
    ? doc.images.map((img) => String(img || '').trim()).filter((img) => img && !img.includes('/uploads/img_'))
    : [];

  return {
    ...doc,
    id: doc._id ? doc._id.toString() : (doc.id || ''),
    image: cleanImage || (cleanImages[0] || ''),
    images: cleanImages.length > 0 ? cleanImages : (cleanImage ? [cleanImage] : []),
    sizes: doc.sizes && doc.sizes.length ? doc.sizes : (doc.availableSizes || ['S', 'M', 'L', 'XL', '2XL']),
    availableSizes: doc.availableSizes && doc.availableSizes.length ? doc.availableSizes : (doc.sizes || ['S', 'M', 'L', 'XL', '2XL']),
    sizeStock: doc.sizeStock || {},
    isCustomizable: Boolean(doc.isCustomizable),
    customizationPrice: custPrice,
    displayOrder: typeof doc.displayOrder === 'number' ? doc.displayOrder : 0,
  };
};

// Helper to determine if a product is out of stock
const isProductOutOfStock = (p) => {
  if (!p) return false;
  if (p.status === 'Out of Stock') return true;
  if (typeof p.stock === 'number' && p.stock <= 0) return true;
  if (p.sizeStock && typeof p.sizeStock === 'object') {
    const vals = Object.values(p.sizeStock).map(Number).filter((n) => !isNaN(n));
    if (vals.length > 0 && vals.reduce((a, b) => a + b, 0) <= 0) return true;
  }
  return false;
};

// Pre-warm storefront and admin products cache immediately
const prewarmProducts = async () => {
  try {
    const [adminProds, storefrontProds, total] = await Promise.all([
      Product.find().sort({ displayOrder: 1, createdAt: -1 }).lean(),
      Product.find({ status: { $ne: 'Draft' } }).sort({ displayOrder: 1, createdAt: -1 }).limit(1000).lean(),
      Product.countDocuments({ status: { $ne: 'Draft' } }),
    ]);
    cachedAdminProducts = adminProds.map(formatProduct);
    cachedAdminProductsTime = Date.now();

    // In-stock products first, Out-of-stock products sink to the bottom
    cachedStorefrontProducts = storefrontProds.map(formatProduct).sort((a, b) => {
      const aOut = isProductOutOfStock(a) ? 1 : 0;
      const bOut = isProductOutOfStock(b) ? 1 : 0;
      return aOut - bOut;
    });
    cachedStorefrontTotal = total;
    cachedStorefrontTime = Date.now();
    console.log(`Prewarmed ${cachedStorefrontProducts.length} storefront & ${cachedAdminProducts.length} admin products in memory.`);
  } catch (err) {
    console.warn('Prewarm products deferred:', err.message);
  }
};
setTimeout(prewarmProducts, 500);

// @route   GET /api/products/admin/all
// @desc    Get all products for admin (instant 0ms response via SWR cache)
// @access  Public / Admin
router.get('/admin/all', async (req, res, next) => {
  try {
    // If cached products exist, return immediately in 0ms and revalidate in background if older than 30s
    if (cachedAdminProducts && cachedAdminProducts.length > 0) {
      if (Date.now() - cachedAdminProductsTime > 30000) {
        Product.find().sort({ displayOrder: 1, createdAt: -1 }).lean().then((products) => {
          cachedAdminProducts = products.map(formatProduct);
          cachedAdminProductsTime = Date.now();
        }).catch(() => {});
      }

      res.set('Cache-Control', 'public, max-age=10, stale-while-revalidate=60');
      return res.status(200).json({
        success: true,
        count: cachedAdminProducts.length,
        data: cachedAdminProducts,
        cached: true,
      });
    }

    // Cold start fetch
    const products = await Product.find().sort({ displayOrder: 1, createdAt: -1 }).lean();
    const formatted = products.map(formatProduct);
    cachedAdminProducts = formatted;
    cachedAdminProductsTime = Date.now();

    res.status(200).json({
      success: true,
      count: formatted.length,
      data: formatted,
    });
  } catch (err) {
    if (cachedAdminProducts && cachedAdminProducts.length > 0) {
      return res.status(200).json({
        success: true,
        count: cachedAdminProducts.length,
        data: cachedAdminProducts,
        fallback: true,
      });
    }
    next(err);
  }
});

// @route   GET /api/products
// @desc    Get active products for storefront (with optional search, sport, team filtering)
// @access  Public
router.get('/', async (req, res, next) => {
  try {
    const { sport, team, category, search, sort, limit = 1000, page = 1 } = req.query;
    const isDefaultStorefrontQuery = !sport && !team && (!category || category === 'all') && !search && !sort && Number(page) === 1;

    // SWR Cache Strategy: If default storefront query and cache exists, return INSTANTLY in 0ms!
    if (isDefaultStorefrontQuery && cachedStorefrontProducts && cachedStorefrontProducts.length > 0) {
      // Revalidate in background if older than 30s
      if (Date.now() - cachedStorefrontTime > STOREFRONT_CACHE_TTL) {
        Product.find({ status: { $ne: 'Draft' } })
          .sort({ displayOrder: 1, createdAt: -1 })
          .limit(1000)
          .lean()
          .then(async (products) => {
            const total = await Product.countDocuments({ status: { $ne: 'Draft' } });
            cachedStorefrontProducts = products.map(formatProduct).sort((a, b) => {
              const aOut = isProductOutOfStock(a) ? 1 : 0;
              const bOut = isProductOutOfStock(b) ? 1 : 0;
              return aOut - bOut;
            });
            cachedStorefrontTotal = total;
            cachedStorefrontTime = Date.now();
          })
          .catch(() => {});
      }

      res.set('Cache-Control', 'public, max-age=15, stale-while-revalidate=60');
      return res.status(200).json({
        success: true,
        count: cachedStorefrontProducts.length,
        total: cachedStorefrontTotal,
        data: cachedStorefrontProducts,
        cached: true,
      });
    }

    let query = { status: { $ne: 'Draft' } };

    if (sport) {
      query.sport = sport;
    }

    if (category && category !== 'all') {
      const catSlugCandidate = category.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
      const catDoc = await Category.findOne({
        $or: [
          { slug: category },
          { slug: catSlugCandidate },
          { name: new RegExp(`^${category.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        ],
      }).lean();

      const names = [category, catSlugCandidate];
      if (catDoc) {
        if (catDoc.name) names.push(catDoc.name);
        if (catDoc.slug) names.push(catDoc.slug);
      }

      const regexList = Array.from(new Set(names.filter(Boolean))).map(
        (n) => new RegExp(`^${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
      );

      query.$or = regexList.flatMap((r) => [
        { category: r },
        { sport: r },
      ]);
    }

    if (team) {
      query.team = new RegExp(team, 'i');
    }

    if (search) {
      const searchRegex = new RegExp(search, 'i');
      query.$or = [
        { name: searchRegex },
        { team: searchRegex },
        { description: searchRegex },
        { category: searchRegex },
        { tags: searchRegex },
      ];
    }

    let reqQuery = Product.find(query).lean();

    if (sort) {
      const sortBy = sort.split(',').join(' ');
      reqQuery = reqQuery.sort(sortBy);
    } else {
      reqQuery = reqQuery.sort({ displayOrder: 1, createdAt: -1 });
    }

    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);
    const startIndex = (pageNum - 1) * limitNum;

    reqQuery = reqQuery.skip(startIndex).limit(limitNum);

    const [products, total] = await Promise.all([
      reqQuery,
      Product.countDocuments(query),
    ]);
    const formatted = products.map(formatProduct).sort((a, b) => {
      const aOut = isProductOutOfStock(a) ? 1 : 0;
      const bOut = isProductOutOfStock(b) ? 1 : 0;
      return aOut - bOut;
    });

    if (isDefaultStorefrontQuery) {
      cachedStorefrontProducts = formatted;
      cachedStorefrontTotal = total;
      cachedStorefrontTime = Date.now();
    }

    res.set('Cache-Control', 'public, max-age=15, stale-while-revalidate=60');
    res.status(200).json({
      success: true,
      count: formatted.length,
      total,
      data: formatted,
    });
  } catch (err) {
    next(err);
  }
});

// @route   GET /api/products/:id
// @desc    Get single product by MongoDB _id or slug
// @access  Public
router.get('/:id', async (req, res, next) => {
  try {
    const isObjectId = req.params.id.match(/^[0-9a-fA-F]{24}$/);
    const product = isObjectId
      ? await Product.findById(req.params.id).lean()
      : await Product.findOne({ slug: req.params.id }).lean();

    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }

    const formatted = formatProduct(product);

    // Compute live sales telemetry only when requested (e.g., admin dashboard)
    if (req.query.telemetry === 'true') {
      try {
        const orders = await Order.find({
          orderStatus: { $ne: 'Cancelled' },
          $or: [
            { paymentStatus: 'Paid' },
            { paymentMethod: { $in: ['Cash on Delivery', 'COD'] } },
          ],
        }).lean();
        let liveSold = 0;
        let liveRevenue = 0;
        const prodIdStr = product._id.toString();
        const prodSlug = (product.slug || '').toLowerCase();
        const prodName = (product.name || '').toLowerCase().trim();

        orders.forEach(o => {
          if (Array.isArray(o.items)) {
            o.items.forEach(item => {
              const itemProdId = (item.productId || '').toString().toLowerCase();
              const itemName = (item.name || '').toLowerCase().trim();
              if (itemProdId === prodIdStr || itemProdId === prodSlug || itemName === prodName) {
                const qty = Number(item.quantity) || 1;
                const unitP = Number(item.unitPrice) || product.price || 0;
                liveSold += qty;
                liveRevenue += (qty * unitP);
              }
            });
          }
        });

        formatted.totalSold = Math.max(Number(product.totalSold) || 0, liveSold);
        formatted.revenueGenerated = Math.max(Number(product.revenueGenerated) || 0, liveRevenue);
      } catch (calcErr) {
        console.error('Error computing live product sales:', calcErr);
      }
    }

    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
    res.status(200).json({
      success: true,
      data: formatted,
    });
  } catch (err) {
    next(err);
  }
});

// @route   POST /api/products
// @desc    Create new product
// @access  Private (Admin or Products Employee)
router.post('/', protect, authorizePermission('products'), async (req, res, next) => {
  try {
    invalidateProductCache();
    const productData = { ...req.body };
    const primaryImg = (productData.image && productData.image.trim()) || 
      (Array.isArray(productData.images) && productData.images.find(img => img && img.trim()));
    if (!primaryImg) {
      return res.status(400).json({
        success: false,
        error: 'Product photo is required. Please upload at least one photo.',
      });
    }
    productData.image = primaryImg;
    if (!Array.isArray(productData.images) || productData.images.length === 0) {
      productData.images = [primaryImg];
    }

    let baseSlug = (productData.slug || productData.name || 'product')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)+/g, '');
    if (!baseSlug) baseSlug = 'product';

    let finalSlug = baseSlug;
    let counter = 2;
    while (await Product.exists({ slug: finalSlug })) {
      finalSlug = `${baseSlug}-${counter}`;
      counter++;
    }
    productData.slug = finalSlug;

    if (productData.category) {
      productData.category = String(productData.category).trim();
      if (!productData.sport) {
        productData.sport = productData.category.toLowerCase();
      }
    }

    if (productData.sizes && !productData.availableSizes) {
      productData.availableSizes = productData.sizes;
    }

    if (productData.sizeStock && typeof productData.sizeStock === 'object' && Object.keys(productData.sizeStock).length > 0) {
      const stockSum = Object.values(productData.sizeStock).reduce((sum, val) => sum + (Number(val) || 0), 0);
      productData.stock = stockSum;
      const inStockSizes = Object.entries(productData.sizeStock)
        .filter(([_, qty]) => Number(qty) > 0)
        .map(([size]) => size);
      if (inStockSizes.length > 0) {
        productData.availableSizes = inStockSizes;
        productData.sizes = inStockSizes;
      }
    } else if (Number(productData.stock) > 0) {
      // If total stock was provided without size breakdown, default standard sizes
      const baseSizes = productData.sizes && productData.sizes.length ? productData.sizes : ['S', 'M', 'L', 'XL'];
      const perSize = Math.max(1, Math.round(Number(productData.stock) / baseSizes.length));
      const autoSizeStock = {};
      baseSizes.forEach(s => { autoSizeStock[s] = perSize; });
      productData.sizeStock = autoSizeStock;
      productData.stock = Number(productData.stock);
      productData.availableSizes = baseSizes;
      productData.sizes = baseSizes;
    }

    if (productData.isCustomizable !== undefined) {
      productData.isCustomizable = Boolean(productData.isCustomizable);
    }

    if (productData.customizationPrice !== undefined) {
      const num = Number(productData.customizationPrice);
      productData.customizationPrice = isNaN(num) ? undefined : Math.max(0, num);
    }

    const product = await Product.create(productData);
    res.status(201).json({
      success: true,
      data: formatProduct(product),
    });
  } catch (err) {
    next(err);
  }
});

// @route   PATCH /api/products/:id
// @desc    Update product
// @access  Private (Admin)
const updateProductHandler = async (req, res, next) => {
  try {
    invalidateProductCache();
    const isObjectId = req.params.id.match(/^[0-9a-fA-F]{24}$/);
    const query = isObjectId ? { _id: req.params.id } : { slug: req.params.id };

    const updateData = { ...req.body };
    const prevProduct = await Product.findOne(query).select('image images slug').lean();

    if (updateData.slug || updateData.name) {
      if (prevProduct) {
        let baseSlug = (updateData.slug || updateData.name || prevProduct.slug)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/(^-|-$)+/g, '');
        if (!baseSlug) baseSlug = 'product';

        let finalSlug = baseSlug;
        let counter = 2;
        while (await Product.exists({ slug: finalSlug, _id: { $ne: prevProduct._id } })) {
          finalSlug = `${baseSlug}-${counter}`;
          counter++;
        }
        updateData.slug = finalSlug;
      }
    }

    if (updateData.image !== undefined || updateData.images !== undefined) {
      const remainingImg = (updateData.image && updateData.image.trim()) ||
        (Array.isArray(updateData.images) && updateData.images.find(img => img && img.trim()));
      if (updateData.image === '' && (!updateData.images || updateData.images.length === 0)) {
        return res.status(400).json({
          success: false,
          error: 'Product photo is required. Cannot remove all product photos.',
        });
      }
      if (remainingImg) {
        updateData.image = remainingImg;
      }
    }
    if (updateData.category) {
      updateData.category = String(updateData.category).trim();
      if (!updateData.sport) {
        updateData.sport = updateData.category.toLowerCase();
      }
    }

    if (updateData.sizes && !updateData.availableSizes) {
      updateData.availableSizes = updateData.sizes;
    }

    if (updateData.sizeStock && typeof updateData.sizeStock === 'object' && Object.keys(updateData.sizeStock).length > 0) {
      const stockSum = Object.values(updateData.sizeStock).reduce((sum, val) => sum + (Number(val) || 0), 0);
      updateData.stock = stockSum;
      const inStockSizes = Object.entries(updateData.sizeStock)
        .filter(([_, qty]) => Number(qty) > 0)
        .map(([size]) => size);
      if (inStockSizes.length > 0) {
        updateData.availableSizes = inStockSizes;
        updateData.sizes = inStockSizes;
      }
    } else if (updateData.stock !== undefined && Number(updateData.stock) > 0 && (!updateData.sizeStock || Object.keys(updateData.sizeStock).length === 0)) {
      const baseSizes = updateData.sizes && updateData.sizes.length ? updateData.sizes : ['S', 'M', 'L', 'XL'];
      const perSize = Math.max(1, Math.round(Number(updateData.stock) / baseSizes.length));
      const autoSizeStock = {};
      baseSizes.forEach(s => { autoSizeStock[s] = perSize; });
      updateData.sizeStock = autoSizeStock;
      updateData.stock = Number(updateData.stock);
    }

    if (updateData.isCustomizable !== undefined) {
      updateData.isCustomizable = Boolean(updateData.isCustomizable);
    }

    if (updateData.customizationPrice !== undefined) {
      const num = Number(updateData.customizationPrice);
      updateData.customizationPrice = isNaN(num) ? undefined : Math.max(0, num);
    }

    const product = await Product.findOneAndUpdate(query, updateData, {
      new: true,
      runValidators: true,
    });

    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }

    // Delete any removed photos from Cloudinary
    if (prevProduct && (updateData.image !== undefined || updateData.images !== undefined)) {
      const oldUrls = [
        prevProduct.image,
        ...(Array.isArray(prevProduct.images) ? prevProduct.images : []),
      ].filter(Boolean);
      const newUrls = new Set(
        [
          product.image,
          ...(Array.isArray(product.images) ? product.images : []),
        ].filter(Boolean)
      );
      const removedUrls = oldUrls.filter((u) => !newUrls.has(u));
      if (removedUrls.length > 0) {
        deleteFromCloudinary(removedUrls).catch(() => {});
      }
    }

    res.status(200).json({
      success: true,
      data: formatProduct(product),
    });
  } catch (err) {
    next(err);
  }
};

// @route   PUT /api/products/reorder
// @route   POST /api/products/reorder
// @desc    Update custom display order for products
// @access  Admin or Products Employee
const reorderProductsHandler = async (req, res, next) => {
  try {
    const { productIds, orders } = req.body;
    const bulkOps = [];

    if (Array.isArray(productIds) && productIds.length > 0) {
      productIds.forEach((id, idx) => {
        if (!id) return;
        const isObjectId = typeof id === 'string' && id.match(/^[0-9a-fA-F]{24}$/);
        const query = isObjectId ? { _id: id } : { slug: String(id).toLowerCase() };
        bulkOps.push({
          updateOne: {
            filter: query,
            update: { $set: { displayOrder: idx } },
          },
        });
      });
    } else if (Array.isArray(orders) && orders.length > 0) {
      orders.forEach((item) => {
        const id = item.id || item._id;
        if (!id) return;
        const isObjectId = typeof id === 'string' && id.match(/^[0-9a-fA-F]{24}$/);
        const query = isObjectId ? { _id: id } : { slug: String(id).toLowerCase() };
        bulkOps.push({
          updateOne: {
            filter: query,
            update: { $set: { displayOrder: Number(item.displayOrder) || 0 } },
          },
        });
      });
    }

    if (bulkOps.length > 0) {
      await Product.bulkWrite(bulkOps);
      invalidateProductCache();
    }

    res.status(200).json({
      success: true,
      message: 'Product display order updated successfully.',
    });
  } catch (err) {
    next(err);
  }
};

router.put('/reorder', protect, authorizePermission('products'), reorderProductsHandler);
router.post('/reorder', protect, authorizePermission('products'), reorderProductsHandler);

router.patch('/:id', protect, authorizePermission('products'), updateProductHandler);
router.put('/:id', protect, authorizePermission('products'), updateProductHandler);

// @route   POST /api/products/bulk-delete
// @desc    Bulk delete products by IDs or slugs
// @access  Admin or Products Employee
router.post('/bulk-delete', protect, authorizePermission('products'), async (req, res, next) => {
  try {
    invalidateProductCache();
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, error: 'No product IDs provided' });
    }

    const objectIds = ids.filter(id => typeof id === 'string' && id.match(/^[0-9a-fA-F]{24}$/));
    const query = {
      $or: [
        { _id: { $in: objectIds } },
        { slug: { $in: ids } },
        { id: { $in: ids } }
      ]
    };

    const productsToDelete = await Product.find(query).select('image images').lean();
    const result = await Product.deleteMany(query);

    const urlsToDelete = productsToDelete.flatMap((p) => [
      p.image,
      ...(Array.isArray(p.images) ? p.images : []),
    ]);
    if (urlsToDelete.length > 0) {
      deleteFromCloudinary(urlsToDelete).catch(() => {});
    }

    res.status(200).json({
      success: true,
      count: result.deletedCount,
      message: `Deleted ${result.deletedCount} products`
    });
  } catch (err) {
    next(err);
  }
});

// @route   DELETE /api/products/:id
// @desc    Delete single product
// @access  Admin or Products Employee
router.delete('/:id', protect, authorizePermission('products'), async (req, res, next) => {
  try {
    invalidateProductCache();
    const isObjectId = req.params.id.match(/^[0-9a-fA-F]{24}$/);
    const query = isObjectId ? { _id: req.params.id } : { $or: [{ slug: req.params.id }, { id: req.params.id }] };

    const product = await Product.findOneAndDelete(query);

    if (!product) {
      return res.status(200).json({ success: true, message: 'Product already deleted or not found' });
    }

    const urlsToDelete = [
      product.image,
      ...(Array.isArray(product.images) ? product.images : []),
    ].filter(Boolean);
    if (urlsToDelete.length > 0) {
      deleteFromCloudinary(urlsToDelete).catch(() => {});
    }

    res.status(200).json({
      success: true,
      data: {},
    });
  } catch (err) {
    next(err);
  }
});

router.invalidateProductCache = invalidateProductCache;
module.exports = router;
module.exports.invalidateProductCache = invalidateProductCache;
