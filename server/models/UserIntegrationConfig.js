const mongoose = require('mongoose');

const userIntegrationConfigSchema = new mongoose.Schema(
    {
        userId: {
            type: String,
            required: true,
            unique: true,
            index: true,
        },
        db: {
            enabled: { type: Boolean, default: false },
            provider: { type: String, enum: ['mongo', 'mysql'], default: 'mongo' },
            mongodbUri: { type: String, default: '' },
            mysqlMode: { type: String, default: 'params' },
            mysqlUri: { type: String, default: '' },
            mysqlHost: { type: String, default: '' },
            mysqlPort: { type: String, default: '3306' },
            mysqlDatabase: { type: String, default: '' },
            mysqlUser: { type: String, default: 'root' },
            mysqlPassword: { type: String, default: '' },
        },
        cloudinary: {
            enabled: { type: Boolean, default: false },
            cloudName: { type: String, default: '' },
            apiKey: { type: String, default: '' },
            apiSecret: { type: String, default: '' },
        },
    },
    { timestamps: true }
);

module.exports =
    mongoose.models.UserIntegrationConfig ||
    mongoose.model('UserIntegrationConfig', userIntegrationConfigSchema);
