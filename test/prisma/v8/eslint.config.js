import root from '../../../eslint.config.js'

export default root.append({
  ignores: ['src/prisma/contract.d.ts', 'src/prisma/contract.json'],
})
