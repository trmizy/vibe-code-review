'use strict';

/**
 * Chặn request chưa đăng nhập.
 */
exports.auth = function (req, res, next) {
  if (!req.headers.authorization) {
    return res.status(401).end();
  }
  next();
};

module.exports.requireAdmin = (req, res, next) => {
  if (req.user && req.user.role === 'admin') return next();
  res.status(403).end();
};
