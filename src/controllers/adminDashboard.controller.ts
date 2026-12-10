import { Response } from "express";

import Vendor from "../models/Vendor";
import User from "../models/User";

import { AuthRequest } from "../middleware/auth.middleware";

// Validate commission configuration inside MongoDB.
//
// A configured commission must:
// - Be numeric.
// - Be between 0 and 100.
// - Contain a maximum of two decimal places.
//
// A zero commission is considered configured.
const validCommissionExpression = {
  $cond: [
    {
      $isNumber: "$commissionRate",
    },
    {
      $and: [
        {
          $gte: ["$commissionRate", 0],
        },
        {
          $lte: ["$commissionRate", 100],
        },
        {
          $lt: [
            {
              $abs: {
                $subtract: [
                  {
                    $multiply: [
                      "$commissionRate",
                      100,
                    ],
                  },
                  {
                    $round: [
                      {
                        $multiply: [
                          "$commissionRate",
                          100,
                        ],
                      },
                      0,
                    ],
                  },
                ],
              },
            },
            1e-8,
          ],
        },
      ],
    },
    false,
  ],
};

// Vendor statuses eligible for commission configuration.
const commissionEligibleExpression = {
  $in: [
    "$status",
    ["approved", "suspended"],
  ],
};

// GET /api/admin/dashboard
export const getAdminDashboard = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    // Verify authentication.
    if (!req.userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    // Verify administrator authorization.
    if (req.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Administrator access required",
      });
    }

    // Retrieve dashboard statistics concurrently.
    const [
      vendorStatisticsResult,
      accountStatisticsResult,
      pendingApplications,
      recentActivity,
    ] = await Promise.all([
      // ----------------------------------------
      // 1. Vendor and commission statistics.
      // ----------------------------------------
      Vendor.aggregate([
        {
          $group: {
            _id: null,

            total: {
              $sum: 1,
            },

            invited: {
              $sum: {
                $cond: [
                  {
                    $eq: ["$status", "invited"],
                  },
                  1,
                  0,
                ],
              },
            },

            pendingReview: {
              $sum: {
                $cond: [
                  {
                    $eq: [
                      "$status",
                      "pending_review",
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            approved: {
              $sum: {
                $cond: [
                  {
                    $eq: ["$status", "approved"],
                  },
                  1,
                  0,
                ],
              },
            },

            rejected: {
              $sum: {
                $cond: [
                  {
                    $eq: ["$status", "rejected"],
                  },
                  1,
                  0,
                ],
              },
            },

            suspended: {
              $sum: {
                $cond: [
                  {
                    $eq: ["$status", "suspended"],
                  },
                  1,
                  0,
                ],
              },
            },

            commissionEligible: {
              $sum: {
                $cond: [
                  commissionEligibleExpression,
                  1,
                  0,
                ],
              },
            },

            commissionConfigured: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      commissionEligibleExpression,
                      validCommissionExpression,
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            approvedWithoutCommission: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      {
                        $eq: [
                          "$status",
                          "approved",
                        ],
                      },
                      {
                        $not: [
                          validCommissionExpression,
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ]),

      // ----------------------------------------
      // 2. Associated vendor account statistics.
      // ----------------------------------------
      Vendor.aggregate([
        {
          $lookup: {
            from: User.collection.name,

            localField: "user",

            foreignField: "_id",

            as: "account",
          },
        },

        {
          $project: {
            account: {
              $arrayElemAt: ["$account", 0],
            },
          },
        },

        {
          $group: {
            _id: null,

            total: {
              $sum: 1,
            },

            active: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      {
                        $eq: [
                          "$account.role",
                          "vendor",
                        ],
                      },
                      {
                        $eq: [
                          "$account.isActive",
                          true,
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            deactivated: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      {
                        $eq: [
                          "$account.role",
                          "vendor",
                        ],
                      },
                      {
                        $eq: [
                          "$account.isActive",
                          false,
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ]),

      // ----------------------------------------
      // 3. Vendors awaiting administrative review.
      // ----------------------------------------
      Vendor.find({
        status: "pending_review",
      })
        .select(
          "businessName contactName contactEmail " +
          "status invitationAcceptedAt createdAt updatedAt"
        )
        .sort({
          updatedAt: 1,
          _id: 1,
        })
        .limit(5)
        .lean(),

      // ----------------------------------------
      // 4. Recent recorded vendor activity.
      // ----------------------------------------
      Vendor.aggregate([
        {
          $project: {
            businessName: 1,
            status: 1,

            events: [
              {
                type: "vendor_invited",

                title: "Vendor invitation created",

                occurredAt: "$createdAt",
              },

              {
                type: "invitation_accepted",

                title: "Vendor accepted invitation",

                occurredAt: "$invitationAcceptedAt",
              },

              {
                type: {
                  $cond: [
                    {
                      $eq: [
                        "$status",
                        "rejected",
                      ],
                    },
                    "vendor_rejected",
                    "vendor_approved",
                  ],
                },

                title: {
                  $cond: [
                    {
                      $eq: [
                        "$status",
                        "rejected",
                      ],
                    },
                    "Vendor application rejected",
                    "Vendor application approved",
                  ],
                },

                occurredAt: "$reviewedAt",
              },

              {
                type: "vendor_suspended",

                title: "Vendor suspended",

                occurredAt: "$suspendedAt",
              },

              {
                type: "vendor_reactivated",

                title: "Vendor reactivated",

                occurredAt: "$reactivatedAt",
              },

              {
                type: "commission_updated",

                title: "Vendor commission updated",

                occurredAt: "$commissionUpdatedAt",
              },
            ],
          },
        },

        // Convert each recorded event into
        // a separate activity entry.
        {
          $unwind: "$events",
        },

        // Exclude events without a valid timestamp.
        {
          $match: {
            "events.occurredAt": {
              $type: "date",
            },
          },
        },

        // Return the latest activities first.
        {
          $sort: {
            "events.occurredAt": -1,
            _id: 1,
            "events.type": 1,
          },
        },

        {
          $limit: 10,
        },

        // Return only required activity fields.
        {
          $project: {
            _id: 0,

            vendorId: "$_id",

            businessName: 1,

            currentStatus: "$status",

            type: "$events.type",

            title: "$events.title",

            occurredAt: "$events.occurredAt",
          },
        },
      ]),
    ]);

    // ----------------------------------------
    // 5. Normalize vendor statistics.
    // ----------------------------------------
    const vendorStats =
      vendorStatisticsResult[0] || {
        total: 0,
        invited: 0,
        pendingReview: 0,
        approved: 0,
        rejected: 0,
        suspended: 0,
        commissionEligible: 0,
        commissionConfigured: 0,
        approvedWithoutCommission: 0,
      };

    // ----------------------------------------
    // 6. Normalize account statistics.
    // ----------------------------------------
    const accountStats =
      accountStatisticsResult[0] || {
        total: 0,
        active: 0,
        deactivated: 0,
      };

    const invalidAccounts = Math.max(
      0,
      accountStats.total -
        accountStats.active -
        accountStats.deactivated
    );

    // ----------------------------------------
    // 7. Calculate commission statistics.
    // ----------------------------------------
    const commissionEligible =
      vendorStats.commissionEligible;

    const commissionConfigured =
      vendorStats.commissionConfigured;

    const commissionUnconfigured = Math.max(
      0,
      commissionEligible -
        commissionConfigured
    );

    const commissionConfigurationPercentage =
      commissionEligible > 0
        ? Math.round(
            (
              commissionConfigured /
              commissionEligible
            ) *
              10000
          ) / 100
        : 0;

    // ----------------------------------------
    // 8. Calculate approval percentage.
    // ----------------------------------------
    const approvalPercentage =
      vendorStats.total > 0
        ? Math.round(
            (
              vendorStats.approved /
              vendorStats.total
            ) *
              10000
          ) / 100
        : 0;

    // ----------------------------------------
    // 9. Return dashboard data.
    // ----------------------------------------
    return res.status(200).json({
      success: true,

      message:
        "Admin dashboard retrieved successfully",

      dashboard: {
        vendors: {
          total: vendorStats.total,

          invited: vendorStats.invited,

          pendingReview:
            vendorStats.pendingReview,

          approved: vendorStats.approved,

          rejected: vendorStats.rejected,

          suspended: vendorStats.suspended,

          approvalPercentage,
        },

        accounts: {
          total: accountStats.total,

          active: accountStats.active,

          deactivated:
            accountStats.deactivated,

          invalid: invalidAccounts,
        },

        commissions: {
          eligible: commissionEligible,

          configured: commissionConfigured,

          unconfigured:
            commissionUnconfigured,

          configurationPercentage:
            commissionConfigurationPercentage,

          approvedWithoutCommission:
            vendorStats.approvedWithoutCommission,
        },

        pendingApplications,

        recentActivity,

        generatedAt: new Date().toISOString(),
      },
    });

  } catch (error) {
    console.error(
      "Admin dashboard error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to retrieve admin dashboard information",
    });
  }
};