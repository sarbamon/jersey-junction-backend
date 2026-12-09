const express = require('express');
const router = express.Router();
const Category = require('../models/Category');
const Product = require('../models/Product');
const { deleteFromCloudinary } = require('../utils/cloudinaryHelper');

// In-memory cache for ultra-fast responses
let cachedActiveCategories = null;
let cachedActiveTime = 0;
let cachedAdminCategories = null;
let cachedAdminTime = 0;
const CACHE_TTL = 30 * 1000; // 30 seconds

function invalidateCategoryCache() {
  cachedActiveCategories = null;
  cachedAdminCategories = null;
  cachedActiveTime = 0;
  cachedAdminTime = 0;
}

// GET active categories for public storefront
router.get('/', async (req, res) => {
  try {
    if (cachedActiveCategories && (Date.now() - cachedActiveTime < CACHE_TTL)) {
      return res.json({ success: true, count: cachedActiveCategories.length, data: cachedActiveCategories });
    }
    const categories = await Category.find({ status: 'Active' }).sort({ order: 1, createdAt: 1 }).lean();
    cachedActiveCategories = categories;
    cachedActiveTime = Date.now();
    res.json({ success: true, count: categories.length, data: categories });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET all categories for admin
router.get('/admin/all', async (req, res) => {
  try {
    if (cachedAdminCategories && (Date.now() - cachedAdminTime < CACHE_TTL)) {
      return res.json({ success: true, count: cachedAdminCategories.length, data: cachedAdminCategories });
    }
    const categories = await Category.find().sort({ order: 1, createdAt: 1 }).lean();
    cachedAdminCategories = categories;
    cachedAdminTime = Date.now();
    res.json({ success: true, count: categories.length, data: categories });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/categories/reorder - Update order of categories
router.put('/reorder', async (req, res) => {
  try {
    invalidateCategoryCache();
    const { orderedIds } = req.body;
    if (Array.isArray(orderedIds)) {
      const updates = orderedIds.map((id, index) => {
        const isObjectId = typeof id === 'string' && id.match(/^[0-9a-fA-F]{24}$/);
        return Category.updateOne(
          isObjectId ? { _id: id } : { $or: [{ slug: id }, { name: id }] },
          { $set: { order: index } }
        );
      });
      await Promise.all(updates);
    }
    const categories = await Category.find().sort({ order: 1, createdAt: 1 }).lean();
    cachedAdminCategories = categories;
    cachedAdminTime = Date.now();
    res.json({ success: true, count: categories.length, data: categories });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST create category
router.post('/', async (req, res) => {
  try {
    invalidateCategoryCache();
    const { name, slug, tag, image, status } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Category name is required' });
    }
    if (!image || !image.trim()) {
      return res.status(400).json({ success: false, message: 'Category photo is required. Please upload an image.' });
    }
    const catSlug = slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const existing = await Category.findOne({ slug: catSlug });
    if (existing) {
      return res.status(400).json({ success: false, message: 'Category with this slug already exists' });
    }
    const maxCat = await Category.findOne().sort({ order: -1 });
    const nextOrder = maxCat && typeof maxCat.order === 'number' ? maxCat.order + 1 : 0;

    const category = await Category.create({
      name: name.trim(),
      slug: catSlug,
      tag: tag || 'Sport Collection',
      image: image.trim(),
      status: status || 'Active',
      order: nextOrder,
    });
    res.status(201).json({ success: true, data: category });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT update category
router.put('/:id', async (req, res) => {
  try {
    invalidateCategoryCache();
    let category = await Category.findById(req.params.id);
    if (!category) {
      // search by slug or custom id if needed
      category = await Category.findOne({ slug: req.params.id });
    }
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }
    if (req.body.image !== undefined && (!req.body.image || !req.body.image.trim())) {
      return res.status(400).json({ success: false, message: 'Category photo is required and cannot be empty.' });
    }

    const oldName = category.name;
    const oldImage = category.image;
    const newName = req.body.name && req.body.name.trim();

    category = await Category.findByIdAndUpdate(category._id, req.body, { new: true, runValidators: true });

    if (oldImage && category.image && oldImage !== category.image) {
      deleteFromCloudinary(oldImage).catch(() => {});
    }

    // If category was renamed, synchronize all products assigned to the old category name
    if (newName && oldName && newName.toLowerCase() !== oldName.toLowerCase()) {
      await Product.updateMany(
        { category: new RegExp(`^${oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        { category: newName, sport: (req.body.slug || newName).toLowerCase() }
      );
    }

    res.json({ success: true, data: category });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/categories/bulk-delete - Delete multiple categories
router.post('/bulk-delete', async (req, res) => {
  try {
    invalidateCategoryCache();
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, message: 'No category IDs provided' });
    }

    const objectIds = ids.filter(id => typeof id === 'string' && id.match(/^[0-9a-fA-F]{24}$/));
    const rawStrings = ids.map(id => decodeURIComponent(String(id)));
    const slugs = rawStrings.map(s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-'));

    const query = {
      $or: [
        { _id: { $in: objectIds } },
        { slug: { $in: ids.concat(rawStrings, slugs) } },
        { name: { $in: rawStrings } }
      ]
    };

    const categoriesToDelete = await Category.find(query).select('image').lean();
    const result = await Category.deleteMany(query);
    invalidateCategoryCache();

    const urlsToDelete = categoriesToDelete.map(c => c.image).filter(Boolean);
    if (urlsToDelete.length > 0) {
      deleteFromCloudinary(urlsToDelete).catch(() => {});
    }
    res.json({
      success: true,
      count: result.deletedCount,
      message: `Deleted ${result.deletedCount} categories successfully`
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// DELETE category
router.delete('/:id', async (req, res) => {
  try {
    invalidateCategoryCache();
    const rawId = req.params.id;
    const isObjectId = rawId && rawId.match(/^[0-9a-fA-F]{24}$/);
    let category = isObjectId ? await Category.findById(rawId) : null;
    if (!category) {
      const decoded = decodeURIComponent(rawId);
      const slugCandidate = decoded.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      category = await Category.findOne({
        $or: [
          { slug: rawId },
          { slug: decoded },
          { slug: slugCandidate },
          { name: decoded },
          { name: new RegExp(`^${decoded.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        ],
      });
    }
    if (!category) {
      invalidateCategoryCache();
      return res.status(200).json({ success: true, message: 'Category already deleted or not found' });
    }
    await Category.findByIdAndDelete(category._id);
    if (category.image) {
      deleteFromCloudinary(category.image).catch(() => {});
    }
    invalidateCategoryCache();
    res.json({ success: true, message: 'Category deleted successfully' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
