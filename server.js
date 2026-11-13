require('dotenv').config();
const app = require('./app');
const connectDB = require('./config/db');
const { startAnalyticsCron } = require('./jobs/analyticsCron');
const { startNewsCron } = require('./jobs/newsCron');
const { startWebinarNotifyCron } = require('./jobs/webinarNotifyCron');
const { startScheduledNotificationCron } = require('./jobs/scheduledNotificationCron');
const { startCrmLeadRetryCron } = require('./jobs/crmLeadRetryCron');
const { startPaymentReconcileCron } = require('./jobs/paymentReconcileCron');
const razorpayConfig = require('./config/razorpay');
const http = require('http');
const { Server } = require('socket.io');
const { registerChatSocket } = require('./sockets/chatSocket');
const logger = require('./utils/logger');

const PORT = process.env.PORT || 3002;

const startServer = async () => {
  try {
    await connectDB();
    startAnalyticsCron();
    startNewsCron();
    startWebinarNotifyCron();
    startScheduledNotificationCron();
    startCrmLeadRetryCron();
    // Prints the active Razorpay mode on every boot — guessing which mode a
    // running server is in is exactly how real cards get charged in testing.
    razorpayConfig.logStartupStatus();
    startPaymentReconcileCron();
    const server = http.createServer(app);

    const io = new Server(server, {
      path: process.env.SOCKET_IO_PATH || '/api/socket',
      cors: { origin: '*', methods: ['GET', 'POST'] },
    });

    registerChatSocket(io);

    server.listen(PORT, () => {
      logger.info(`Server is running on port ${PORT}`);
      logger.info(`Socket.IO path: ${process.env.SOCKET_IO_PATH || '/api/socket'}`);
    });
  } catch (err) {
    logger.error('Failed to start server:', err.message);
    process.exit(1);
  }
};

startServer();

