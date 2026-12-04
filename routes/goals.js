const router = require('express').Router();
const auth = require('../middleware/auth');
const goalsController = require('../controllers/goalsController');

router.post('/user-save', auth, goalsController.saveUserGoals);

module.exports = router;
