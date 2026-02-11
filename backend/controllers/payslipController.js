const fs = require("fs");
const path = require("path");
const PDFDocument = require("pdfkit");

const Payroll = require("../models/Payroll");
const Employee = require("../models/Employee");
const Payslip = require("../models/Payslip");

const PUBLIC_PAYSLIP_DIR = path.join(__dirname, "..", "public", "payslips");

const toNumber = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const totalFromObject = (obj) =>
  Object.values(obj).reduce((sum, value) => sum + toNumber(value), 0);

const normalizePeriod = (dateValue) => {
  const d = new Date(dateValue);
  if (Number.isNaN(d.getTime())) return "N/A";
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
};

const buildSalaryBreakdown = (payroll) => {
  const earnings = {
    basic: toNumber(payroll.basic),
    hra: toNumber(payroll.hra),
    allowances: toNumber(payroll.allowances),
  };

  if (payroll.overtimePay !== undefined) {
    earnings.overtimePay = toNumber(payroll.overtimePay);
  }

  const deductions = {};
  const deductionKeys = ["pf", "esi", "professionalTax", "tax", "lopAmount"];
  deductionKeys.forEach((key) => {
    if (payroll[key] !== undefined) deductions[key] = toNumber(payroll[key]);
  });

  const earningsTotal = totalFromObject(earnings);
  const deductionsTotal = totalFromObject(deductions);

  let netSalary = toNumber(payroll.netSalary);
  if (!netSalary) {
    const grossSalary = toNumber(payroll.grossSalary) || earningsTotal;
    netSalary = grossSalary - deductionsTotal;
  }

  // Keep values safe for display/records.
  netSalary = Number(Math.max(0, netSalary).toFixed(2));

  return { earnings, deductions, netSalary };
};

const generatePayslipPdf = async ({
  payroll,
  employee,
  earnings,
  deductions,
  netSalary,
  payPeriod,
  issueDate,
}) => {
  await fs.promises.mkdir(PUBLIC_PAYSLIP_DIR, { recursive: true });

  const safeEmployeeCode = (employee.employeeCode || "employee").replace(
    /[^a-zA-Z0-9_-]/g,
    "_"
  );
  const fileName = `payslip-${safeEmployeeCode}-${payroll._id}-${Date.now()}.pdf`;
  const filePath = path.join(PUBLIC_PAYSLIP_DIR, fileName);
  const pdfUrl = `/public/payslips/${fileName}`;

  await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: "A4" });
    const stream = fs.createWriteStream(filePath);

    doc.pipe(stream);

    doc.fontSize(20).text("Payslip", { align: "center" });
    doc.moveDown();

    doc.fontSize(12).text(`Employee: ${employee.name || "-"}`);
    doc.text(`Employee Code: ${employee.employeeCode || "-"}`);
    doc.text(`Email: ${employee.email || "-"}`);
    doc.text(`Pay Period: ${payPeriod}`);
    doc.text(`Issue Date: ${new Date(issueDate).toLocaleDateString()}`);
    doc.moveDown();

    doc.fontSize(13).text("Earnings");
    Object.entries(earnings).forEach(([key, value]) => {
      doc.fontSize(11).text(`${key}: ${toNumber(value).toFixed(2)}`);
    });
    doc.fontSize(11).text(`Total Earnings: ${totalFromObject(earnings).toFixed(2)}`);
    doc.moveDown();

    doc.fontSize(13).text("Deductions");
    if (Object.keys(deductions).length === 0) {
      doc.fontSize(11).text("No deductions");
    } else {
      Object.entries(deductions).forEach(([key, value]) => {
        doc.fontSize(11).text(`${key}: ${toNumber(value).toFixed(2)}`);
      });
      doc
        .fontSize(11)
        .text(`Total Deductions: ${totalFromObject(deductions).toFixed(2)}`);
    }
    doc.moveDown();

    doc
      .fontSize(14)
      .text(`Net Salary: ${toNumber(netSalary).toFixed(2)}`, {
        underline: true,
      });

    doc.end();

    stream.on("finish", resolve);
    stream.on("error", reject);
    doc.on("error", reject);
  });

  return { filePath, pdfUrl };
};

// POST /api/payslips/generate
exports.generatePayslip = async (req, res) => {
  try {
    const { payrollId } = req.body;

    if (!payrollId) {
      return res.status(400).json({ message: "payrollId is required" });
    }

    const payroll = await Payroll.findById(payrollId).lean();
    if (!payroll) {
      return res.status(404).json({ message: "Payroll record not found" });
    }

    // Only finalized payrolls can generate payslips.
    if (payroll.status !== "APPROVED") {
      return res.status(400).json({
        message: "Payslip can only be generated for APPROVED payroll",
      });
    }

    if (String(payroll.organizationId) !== String(req.user.organizationId)) {
      return res.status(403).json({ message: "Access denied" });
    }

    const existingPayslip = await Payslip.findOne({ payrollId: payroll._id }).lean();
    if (existingPayslip) {
      return res.status(409).json({
        message: "Payslip already exists for this payroll",
        payslip: existingPayslip,
      });
    }

    const employee = await Employee.findOne({
      employeeCode: payroll.employeeCode,
      organizationId: payroll.organizationId,
    }).lean();

    if (!employee) {
      return res.status(404).json({ message: "Employee not found for payroll" });
    }

    const { earnings, deductions, netSalary } = buildSalaryBreakdown(payroll);
    const payPeriod = normalizePeriod(payroll.periodStart);
    const issueDate = new Date();

    const { pdfUrl } = await generatePayslipPdf({
      payroll,
      employee,
      earnings,
      deductions,
      netSalary,
      payPeriod,
      issueDate,
    });

    const payslip = await Payslip.create({
      employeeId: employee._id,
      payrollId: payroll._id,
      earnings,
      deductions,
      netSalary,
      payPeriod,
      issueDate,
      pdfUrl,
    });

    const fullPdfUrl = `${req.protocol}://${req.get("host")}${pdfUrl}`;

    return res.status(201).json({
      message: "Payslip generated successfully",
      payslip,
      pdfUrl: fullPdfUrl,
    });
  } catch (error) {
    console.error("PAYSLIP GENERATION ERROR:", error);
    return res.status(500).json({ message: "Failed to generate payslip" });
  }
};

// GET /api/payslips/:id
exports.getPayslipById = async (req, res) => {
  try {
    const { id } = req.params;
    const returnUrlOnly = req.query.mode === "url";

    const payslip = await Payslip.findById(id).populate("employeeId").lean();
    if (!payslip) {
      return res.status(404).json({ message: "Payslip not found" });
    }

    const payroll = await Payroll.findById(payslip.payrollId).lean();
    if (!payroll) {
      return res.status(404).json({ message: "Payroll record not found" });
    }

    if (String(payroll.organizationId) !== String(req.user.organizationId)) {
      return res.status(403).json({ message: "Access denied" });
    }

    // Employee can only access their own payslip.
    if (
      req.user.role === "EMPLOYEE" &&
      String(payslip.employeeId?.userId) !== String(req.user.userId)
    ) {
      return res.status(403).json({ message: "Access denied" });
    }

    const fullPdfUrl = `${req.protocol}://${req.get("host")}${payslip.pdfUrl}`;
    if (returnUrlOnly) {
      return res.status(200).json({ payslipId: payslip._id, pdfUrl: fullPdfUrl });
    }

    const fileName = path.basename(payslip.pdfUrl);
    const filePath = path.join(PUBLIC_PAYSLIP_DIR, fileName);

    try {
      await fs.promises.access(filePath, fs.constants.F_OK);
    } catch (_) {
      return res.status(404).json({ message: "Payslip PDF file not found" });
    }

    return res.sendFile(filePath);
  } catch (error) {
    console.error("GET PAYSLIP ERROR:", error);
    return res.status(500).json({ message: "Failed to fetch payslip" });
  }
};
