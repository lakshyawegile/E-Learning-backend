const { Schema, model, Types } = require('mongoose');

const enrollmentSchema = new Schema(
  {
    userId: { type: Types.ObjectId, ref: 'User', required: true },
    courseId: { type: Types.ObjectId, ref: 'Course', required: true },
    // couponId: { type: Types.ObjectId, ref: 'Coupon', default: null },
    soldBy: { type: Types.ObjectId, ref: 'User', default: null },
    finalPricePaid: { type: Number, required: true, min: 0 },
    status: { type: String, enum: ['ACTIVE', 'CANCELLED', 'REFUNDED'], default: 'ACTIVE' },
  },
  { timestamps: true }
);

// A user's enrollments (dashboard, GET /api/courses/my)
enrollmentSchema.index({ userId: 1, status: 1, createdAt: -1 });
// Popular courses: active enrollments counted per course
enrollmentSchema.index({ status: 1, courseId: 1 });

module.exports = model('Enrollment', enrollmentSchema);

