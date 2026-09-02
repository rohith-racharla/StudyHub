require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const client = require('prom-client');

// Import middleware
const errorHandler = require('./middleware/errorHandler');
const authMiddleware = require('./middleware/auth');

// Import routes
const authRoutes = require('./routes/auth');
const subjectRoutes = require('./routes/subjects');
const noteRoutes = require('./routes/notes');
const taskRoutes = require('./routes/tasks');

const app = express();

// Prometheus Metrics Setup
// Create a dedicated registry
const register = new client.Registry();

// Add default Node.js metrics: heap, GC pause, event loop lag, active handles
client.collectDefaultMetrics({
    register,
    prefix: 'studyhub_',
});

// Counter - total HTTP requests, broken down by method, route, and status code
const httpRequestsTotal = new client.Counter({
    name: 'studyhub_http_requests_total',
    help: 'Total number of HTTP requests received',
    labelNames: ['method', 'route', 'status_code'],
    registers: [register],
});

// Histogram - request latency in seconds (enables p50 / p95 / p99 in Grafana)
const httpRequestDurationSeconds = new client.Histogram({
    name: 'studyhub_http_request_duration_seconds',
    help: 'HTTP request latency in seconds',
    labelNames: ['method', 'route', 'status_code'],
    // Buckets chosen to capture typical API response times
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
    registers: [register],
});

// Gauge - current number of MongoDB connections (updated on each /metrics scrape)
const mongodbConnectionsGauge = new client.Gauge({
    name: 'studyhub_mongodb_connections_current',
    help: 'Current number of active MongoDB connections in the pool',
    registers: [register],
});

/*
 * Normalize a raw URL path to a low-cardinality route label.
 * Strips ObjectId-style segments so Prometheus doesn't create a new
 * time-series per document ID.
 *
 * Examples:
 *   /api/notes/507f1f77bcf86cd799439011  →  /api/notes/:id
 *   /api/subjects/64a1b2c3d4e5f6a7b8c9d0e1 →  /api/subjects/:id
 */
function normalizeRoute(req) {
    // Prefer Express's matched route pattern (most accurate)
    if (req.route && req.route.path) {
        const base = req.baseUrl || '';
        return base + req.route.path;
    }
    // Fallback: strip 24-char hex ObjectIds and numeric IDs from the raw URL
    return req.path
        .replace(/\/[0-9a-fA-F]{24}/g, '/:id')
        .replace(/\/\d+/g, '/:id');
}

// Middleware
app.use(cors());
app.use(express.json());

// Request timing middleware
// Skips /metrics itself to avoid self-referential metric noise.
app.use((req, res, next) => {
    if (req.path === '/metrics') return next();

    const end = httpRequestDurationSeconds.startTimer();
    res.on('finish', () => {
        const route = normalizeRoute(req);
        const labels = {
            method: req.method,
            route,
            status_code: res.statusCode,
        };
        httpRequestsTotal.inc(labels);
        end(labels);
    });
    next();
});

// Health check endpoints (for Kubernetes)
app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'healthy',
        timestamp: new Date().toISOString()
    });
});

app.get('/ready', async (req, res) => {
    try {
        // Check database connection
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({
                status: 'not ready',
                reason: 'Database not connected'
            });
        }
        res.status(200).json({
            status: 'ready',
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        res.status(503).json({
            status: 'not ready',
            reason: error.message
        });
    }
});

// Prometheus metrics endpoint
// Unauthenticated - Prometheus scrapes this from within the cluster.
// Returns metrics in the Prometheus text exposition format (content-type: text/plain).
app.get('/metrics', async (req, res) => {
    try {
        // Snapshot current MongoDB connection pool count before returning metrics
        const conn = mongoose.connection;
        if (conn && conn.db) {
            mongodbConnectionsGauge.set(
                conn.pool ? conn.pool.totalConnectionCount : 0
            );
        }
        res.set('Content-Type', register.contentType);
        res.end(await register.metrics());
    } catch (error) {
        res.status(500).end(error.message);
    }
});

// API Routes
app.get('/api', (req, res) => {
    res.json({
        message: 'Welcome to StudyHub API',
        version: '1.0.0',
        endpoints: {
            auth: '/api/auth',
            subjects: '/api/subjects',
            notes: '/api/notes',
            tasks: '/api/tasks'
        }
    });
});

// Public routes
app.use('/api/auth', authRoutes);

// Protected routes (require authentication)
app.use('/api/subjects', authMiddleware, subjectRoutes);
app.use('/api/notes', authMiddleware, noteRoutes);
app.use('/api/tasks', authMiddleware, taskRoutes);

// 404 handler
app.use((req, res) => {
    res.status(404).json({
        success: false,
        error: 'Route not found'
    });
});

// Error handler
app.use(errorHandler);

// Database connection and server start
const PORT = process.env.PORT || 5000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/studyhub';

mongoose.connect(MONGODB_URI)
    .then(() => {
        console.log('✅ Connected to MongoDB');
        app.listen(PORT, () => {
            console.log(`🚀 Server running on port ${PORT}`);
            console.log(`📊 Health check: http://localhost:${PORT}/health`);
            console.log(`📊 Readiness check: http://localhost:${PORT}/ready`);
        });
    })
    .catch((error) => {
        console.error('❌ MongoDB connection error:', error.message);
        process.exit(1);
    });

// Graceful shutdown
process.on('SIGTERM', async () => {
    console.log('SIGTERM received. Shutting down gracefully...');
    await mongoose.connection.close();
    process.exit(0);
});

process.on('SIGINT', async () => {
    console.log('SIGINT received. Shutting down gracefully...');
    await mongoose.connection.close();
    process.exit(0);
});

module.exports = app;
