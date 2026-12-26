const mongoose = require('mongoose');

const McpTokenSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        label: {
            type: String,
            required: true,
            trim: true,
            maxlength: 80,
        },
        prefix: {
            type: String,
            required: true,
            trim: true,
        },
        tokenHash: {
            type: String,
            required: true,
            unique: true,
            index: true,
        },
        encryptedToken: {
            type: String,
            default: null,
        },
        scopes: {
            type: [String],
            default: ['read:devices', 'read:logs', 'read:files'],
        },
        allowDestructive: {
            type: Boolean,
            default: false,
        },
        lastUsedAt: {
            type: Date,
            default: null,
        },
        expiresAt: {
            type: Date,
            default: null,
        },
        revokedAt: {
            type: Date,
            default: null,
        },
    },
    { timestamps: true }
);

module.exports = mongoose.models.McpToken || mongoose.model('McpToken', McpTokenSchema);
