const express = require('express');
const cors = require('cors');
const compression = require('compression');
const routes = require('./routes');
const apiLogger = require('./middlewares/logger');
const timing = require('./middlewares/timing');

const app = express();

// Allow CORS for frontend clients (adjust origin as needed)
app.use(timing);
app.use(cors());
// gzip/brotli for responses over 1 KB; images and video are left as they are
app.use(compression());
app.use(express.json());
app.use(apiLogger);
app.use('/api', routes);

module.exports = app;

