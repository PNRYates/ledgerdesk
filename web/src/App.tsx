import { useEffect } from 'react'
import { BrowserRouter, Route, Routes } from 'react-router-dom'
import { invalidateAll } from './api'
import { Layout } from './components/Layout'
import Accounts from './pages/Accounts'
import Dashboard from './pages/Dashboard'
import Register from './pages/Register'
import Reports from './pages/Reports'
import Transactions from './pages/Transactions'

export default function App() {
  useEffect(() => {
    const vis = () => document.visibilityState === 'visible' && invalidateAll()
    document.addEventListener('visibilitychange', vis)
    return () => document.removeEventListener('visibilitychange', vis)
  }, [])
  return (
    <BrowserRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<Dashboard />} />
          <Route path="accounts" element={<Accounts />} />
          <Route path="accounts/:guid" element={<Register />} />
          <Route path="transactions" element={<Transactions />} />
          <Route path="reports" element={<Reports />} />
        </Route>
      </Routes>
    </BrowserRouter>
  )
}
