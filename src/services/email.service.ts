
import { getResendClient, getEmailSender } from "../config/resend";

interface VendorInvitationEmailParams {
  email: string;
  contactName: string;
  businessName: string;
  invitationUrl: string;
}

export const sendVendorInvitationEmail = async ({
  email,
  contactName,
  businessName,
  invitationUrl,
}: VendorInvitationEmailParams) => {
  console.log("Email configuration:", {
  apiKeyConfigured: Boolean(
    process.env.RESEND_API_KEY
  ),
  sender: process.env.EMAIL_FROM,
  environment: process.env.NODE_ENV,
});
  const resend = getResendClient();
  const from = getEmailSender();
  console.log("Resend client initialized successfully");

  const { data, error } = await resend.emails.send({
    from,
    to: [email],
    subject: "You're invited to join our marketplace",
    html: `
      <!DOCTYPE html>
      <html>
        <body style="margin:0;padding:32px;background:#f7f4ec;font-family:Arial,sans-serif;color:#292d29;">
          <div style="max-width:560px;margin:auto;background:#ffffff;padding:36px;border-radius:12px;">
            <h1 style="color:#164e41;">Vendor Invitation</h1>

            <p>Hello ${escapeHtml(contactName)},</p>

            <p>
              You have been invited to join our marketplace as a vendor
              representing <strong>${escapeHtml(businessName)}</strong>.
            </p>

            <p>
              To get started, set up your account password using the
              button below.
            </p>

            <p style="margin:32px 0;">
              <a
                href="${escapeHtml(invitationUrl)}"
                style="background:#164e41;color:#ffffff;padding:14px 24px;text-decoration:none;border-radius:6px;display:inline-block;"
              >
                Accept Invitation
              </a>
            </p>

            <p>
              This invitation expires in 48 hours and can only be used once.
            </p>

            <p>
              If you were not expecting this invitation, you can ignore
              this email.
            </p>

            <hr style="border:none;border-top:1px solid #eeeeee;margin:32px 0;" />

            <p style="font-size:12px;color:#777d75;">
              This is an automated email. Please do not reply.
            </p>
          </div>
        </body>
      </html>
    `,
  });

  if (error) {
    console.error("Vendor invitation email error:", error);
    throw new Error("Unable to send vendor invitation email");
  }

  return data;
};

// Escape user-provided values before inserting them into HTML.
const escapeHtml = (value: string) => {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };

    return entities[character];
  });
};
