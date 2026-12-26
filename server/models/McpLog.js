const mongoose = require('mongoose');

const McpLogSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        userEmail: {
            type: String,
            default: '',
            index: true,
        },
        tokenId: {
            type: String,
            default: '',
            index: true,
        },
        tokenLabel: {
            type: String,
            default: '',
        },
        toolName: {
            type: String,
            required: true,
            index: true,
        },
        deviceId: {
            type: String,
            default: null,
            index: true,
        },
        requestArgs: {
            type: mongoose.Schema.Types.Mixed,
            default: {},
        },
        responsePayload: {
            type: mongoose.Schema.Types.Mixed,
            default: null,
        },
        status: {
            type: String,
            enum: ['ok', 'error'],
            default: 'ok',
            index: true,
        },
        errorMessage: {
            type: String,
            default: null,
        },
        durationMs: {
            type: Number,
            default: 0,
        },
        transport: {
            type: String,
            default: 'http',
        },
    },
    { timestamps: true }
);

McpLogSchema.index({ createdAt: -1 });

module.exports = mongoose.models.McpLog || mongoose.model('McpLog', McpLogSchema);
