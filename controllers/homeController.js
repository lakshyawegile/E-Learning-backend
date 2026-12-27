const { DashboardConfig } = require('../models');
const { defaultSections, defaultAddons } = require('./dashboardConfigController');
const {
  findBanners,
  findPopularCourses,
  findRecommendedCourses,
  findContinueCourses,
  findFreeVideos,
} = require('./dashboardController');
const { findFounderData } = require('./founderController');
const logger = require('../utils/logger');

const EMPTY_FOUNDER = { name: '', designation: '', imageUrl: '', message: '', videoUrl: '' };

/** One failed part comes back empty instead of failing the whole Home screen. */
const orEmpty = async (name, load, fallback) => {
  try {
    return await load();
  } catch (err) {
    logger.error(`getHome ${name} error:`, err);
    return fallback;
  }
};

/** Same rule as GET /api/dashboard: an unset course section is popular first, then recommended. */
const withCourseType = (sections) => {
  let courseIndex = 0;
  return sections.map((section) => {
    if (section.key !== 'course') return section;
    const fallback = courseIndex === 0 ? 'popular' : 'recommended';
    courseIndex += 1;
    const sectionType = ['popular', 'recommended'].includes(section.sectionType) ? section.sectionType : fallback;
    return { ...section, sectionType };
  });
};

/**
 * GET /api/home
 *
 * Replaces /dashboard/sections plus the calls the app made after it. Items have
 * the same fields as those endpoints, with the same limits the app asked for.
 *
 * It deliberately does not pick a popup: that records a view, and stays with
 * GET /api/app-open. Shorts are left empty because the app reads them from
 * GET /api/short-videos.
 */
const getHome = async (req, res) => {
  try {
    const { organizationId, userId } = req.user;
    if (!organizationId) return res.status(400).json({ message: 'User organization not found' });

    const config = await orEmpty('config', () => DashboardConfig.findOne({ organizationId }).lean(), null);
    const addons = config?.addons && typeof config.addons === 'object' ? config.addons : defaultAddons();
    const sections = withCourseType(
      (config?.sections?.length ? config.sections : defaultSections())
        .filter((s) => s.isActive !== false)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    );

    const wants = (key, sectionType) =>
      sections.some((s) => s.key === key && (!sectionType || s.sectionType === sectionType));

    // A section the admin has switched off costs no query
    const [popular, recommended, continued, freeVideos, banners, founder] = await Promise.all([
      wants('course', 'popular') ? orEmpty('popular', () => findPopularCourses(organizationId, userId, 10), []) : [],
      wants('course', 'recommended') ? orEmpty('recommended', () => findRecommendedCourses(organizationId, userId, 10), []) : [],
      wants('continue') ? orEmpty('continue', () => findContinueCourses(organizationId, userId, 20), []) : [],
      wants('freeVideos') ? orEmpty('freeVideos', () => findFreeVideos(organizationId, 10), []) : [],
      orEmpty('banners', () => findBanners(organizationId), { carousel: [], inline: [] }),
      orEmpty('founder', () => findFounderData(organizationId), EMPTY_FOUNDER),
    ]);

    const dataFor = (section) => {
      if (section.key === 'course') return section.sectionType === 'popular' ? popular : recommended;
      if (section.key === 'continue') return continued;
      if (section.key === 'freeVideos') return freeVideos;
      return [];
    };

    return res.json({
      success: true,
      data: {
        addons,
        sections: sections.map((s) => ({ ...s, data: dataFor(s) })),
        banners,
        founder,
      },
    });
  } catch (err) {
    logger.error('getHome error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

module.exports = { getHome };
