// Mobile API v1 - تجميع كل الـ modules
const express = require('express');
const router = express.Router();

router.use('/', require('./profilePrompts'));
router.use('/', require('./userStatus'));
router.use('/', require('./nameStyle'));
router.use('/', require('./avatarFrame'));
router.use('/', require('./profileCover'));
router.use('/', require('./profileSong'));
router.use('/', require('./users'));
router.use('/', require('./privacy'));
router.use('/', require('./premium'));
router.use('/', require('./blocking'));
router.use('/', require('./conversations'));
router.use('/', require('./messages'));
router.use('/', require('./liveLocation'));
router.use('/', require('./games'));
router.use('/', require('./storyHighlights'));
router.use('/', require('./stories'));
router.use('/', require('./stickers'));
router.use('/', require('./notifications'));
router.use('/', require('./device'));
router.use('/', require('./reports'));
router.use('/', require('./support'));
router.use('/', require('./warnings'));
router.use('/', require('./wheel'));
router.use('/', require('./bootstrap'));
// ⚠️ friendLists قبل friends — حتى لا يلتقط DELETE /friends/:userId مسار /friends/lists/:id
router.use('/', require('./friendLists'));
router.use('/', require('./friends'));

module.exports = router;
