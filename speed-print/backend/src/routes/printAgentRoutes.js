const express = require('express');
const printAgentController = require('../controllers/printAgentController');
const { requireAgentAuth } = require('../middleware/agentAuthMiddleware');

const router = express.Router();

router.use(requireAgentAuth);
router.post('/heartbeat', printAgentController.heartbeat);
router.get('/jobs', printAgentController.listAvailableJobs);
router.post('/jobs/:jobId/claim', printAgentController.claimJob);
router.get('/jobs/:jobId/file', printAgentController.downloadJobFile);
router.post('/jobs/:jobId/status', printAgentController.updateJobStatus);

module.exports = router;

