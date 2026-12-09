const isSuperAdmin = user => user?.role === 'superadmin';
const canConfigureProject = user => isSuperAdmin(user) || user?.role === 'admin';
const canDeploy = user => canConfigureProject(user) || user?.role === 'operator';

function projectScope(user, field = '_id') {
  if (isSuperAdmin(user) || user?.allProjects === true) return {};
  return { [field]: { $in: user?.projectIds || [] } };
}

function projectFilter(user, id, field = '_id') {
  return { $and: [{ [field]: id }, projectScope(user, field)] };
}

function requireDeployAccess(user) {
  if (!canDeploy(user)) throw Object.assign(new Error('Deployment access required'), { status: 403 });
}

function requireProjectAdmin(user) {
  if (!canConfigureProject(user)) throw Object.assign(new Error('Project administrator access required'), { status: 403 });
}

module.exports = { isSuperAdmin, canConfigureProject, canDeploy, projectScope, projectFilter, requireDeployAccess, requireProjectAdmin };
